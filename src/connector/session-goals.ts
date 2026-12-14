import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import type { Store } from "../server/store.js";
import { digest } from "../server/security.js";
import { ensure, AppError } from "../shared/contracts.js";
import { message } from "../shared/i18n.js";
import { commandScope } from "../shared/slash-commands.js";
import { parseGoal, type GoalView, type SessionGoal } from "../shared/session-goals.js";
import { CodexRuntime, clearClaudeGoal, discoverClaudeCommands, type RuntimeHandle } from "./runtime.js";
import { availableActions, readClaudeGoal } from "./goal-state.js";

/** 目标与操作回执只写环境账本，版本仅随可操作状态变化，计量更新不打断用户输入。 */
export class SessionGoals {
  constructor(
    private store: Store,
    private handles: Map<string, RuntimeHandle>,
    private notify: (method: string, payload: any) => void,
  ) {}

  save(id: string, goal: SessionGoal | null, executionId?: string) {
    const session = this.store.get("localSessions", id);
    const old = session.goal ?? null;
    if (executionId && session.goalExecutionId !== executionId) return;
    // 移除缺失的可选统计，保持与 SQLite JSON 回读一致，避免查询触发循环通知。
    if (goal) goal = JSON.parse(JSON.stringify(goal));
    if (isDeepStrictEqual(old, goal)) return;
    const changed = old?.objective !== goal?.objective || old?.status !== goal?.status ||
      old?.present !== goal?.present || old?.tokenBudget !== goal?.tokenBudget;
    const revision = (session.goalRevision ?? 0) + Number(changed);
    this.store.put("localSessions", { goal, goalRevision: revision }, id);
    if (session.goalExecutionId) {
      // Claude 先结束查询再执行清除，最后一次执行的回看也应保留清除结果。
      if (goal?.status === "cleared") {
        const execution = this.store.get("localExecutions", session.goalExecutionId);
        if (execution.goalResult?.present && execution.goalResult.status !== "complete")
          this.store.put("localExecutions", { goalResult: goal }, execution.id);
      }
      this.notify("execution.event", { executionId: session.goalExecutionId, goalChanged: true, goalRevision: revision });
    }
  }

  private view(sessionId: string, runtime: string): GoalView {
    const local = this.store.findBy("localSessions", "id", sessionId)[0];
    const execution = this.store.findBy("localExecutions", "sessionId", sessionId)
      .find(e => ["running", "waiting", "starting", "stopping"].includes(e.status));
    const goal = local?.goal ?? null;
    return {
      sessionId, revision: local?.goalRevision ?? 0, goal,
      executionId: execution?.id, executionStatus: execution?.status,
      controls: availableActions(runtime, goal, execution?.status),
    };
  }

  /** 读取和控制共用目录、运行时及看板历史校验。启动时由 Engine 持有同一会话门闩。 */
  async request(p: any, cwd: string, config: any, start = false) {
    const scope = commandScope.parse(p);
    const id = p.sessionId === undefined ? "" : z.uuid().parse(p.sessionId);
    const local = this.store.findBy("localSessions", "id", id)[0];
    ensure(!local || (local.cwd === cwd && isDeepStrictEqual(commandScope.parse(local), scope) &&
      local.claudeMode !== "environment" && !this.store.findBy("localExecutions", "sessionId", id).some(e => e.workflow)),
      "GOAL_SCOPE", message("goal.scope"), 403);
    const action = p.goal === undefined ? undefined : parseGoal(p.goal, scope.runtime);
    ensure(!action || (id && start === (action.action === "set" || action.action === "resume")),
      "GOAL_SCOPE", message("goal.scope"), 403);
    const receipt = action && !start ? digest(JSON.stringify(["goal", id, z.uuid().parse(p.operationId)])) : "";
    const hash = digest(JSON.stringify(action ?? null));
    if (receipt) {
      const known = this.store.findBy("goalReceipts", "id", receipt)[0];
      if (known) {
        ensure(known.hash === hash, "IDEMPOTENCY_CONFLICT", message("errors.IDEMPOTENCY_CONFLICT.the.operation.content.has.changed"), 409);
        ensure(known.applied, "GOAL_UNKNOWN", message("goal.unknown"), 409);
        return this.view(id, scope.runtime);
      }
    }
    const initial = this.view(id, scope.runtime);
    let handle = initial.executionId ? this.handles.get(initial.executionId) : undefined;
    // Codex 会为历史读取保留最后一个进程。清除目标也要写入线程，另起进程会与它冲突。
    if (!initial.executionId && scope.runtime === "codex" && local?.goalExecutionId) {
      const retained = this.handles.get(local.goalExecutionId);
      if (retained instanceof CodexRuntime && retained.ownsThread(local.nativeId)) handle = retained;
    }
    let reader: CodexRuntime | undefined;
    try {
      let actual: SessionGoal | null | undefined;
      if (scope.runtime === "codex") {
        if (handle instanceof CodexRuntime) {
          actual = await handle.readGoal();
        } else {
          reader = new CodexRuntime({
            event() {}, native() {}, interaction() {}, done() {}, handoff: async () => {},
          }, config);
          actual = await reader.openGoal(local?.nativeId);
        }
      } else {
        ensure(config.apiKey && config.baseUrl, "CONFIG_REQUIRED",
          message("errors.CONFIG_REQUIRED.configure.the.custom.claude.endpoint.and"), 409);
        if (!handle && !start && action?.action !== "clear") {
          const commands = await discoverClaudeCommands(cwd, config);
          ensure(commands.some(c => c.builtin && c.name === "goal"),
            "GOAL_UNSUPPORTED", message("goal.unsupported"), 409);
        }
        if (local?.nativeId && !handle) {
          actual = await readClaudeGoal(local.nativeId, config.home);
          ensure(actual !== undefined || !initial.goal?.present, "GOAL_UNKNOWN", message("goal.unknown"), 409);
          if (actual?.status === "active" && actual.objective === initial.goal?.objective &&
            ["blocked", "error", "unknown"].includes(initial.goal.status) && initial.goal.present) actual = initial.goal;
        }
      }
      const current = this.view(id, scope.runtime);
      if (local && actual !== undefined && initial.revision === current.revision &&
          initial.executionId === current.executionId) {
        if (actual) this.save(id, actual);
        else if (current.goal?.present) this.save(id, { ...current.goal, present: false, status: "unknown" });
      }
      const view = this.view(id, scope.runtime);
      if (!action) return view;
      ensure(action.revision === view.revision, "GOAL_STALE", message("goal.stale"), 409);
      if (action.action === "set")
        ensure(!view.goal?.present || action.replace, "GOAL_REPLACE", message("goal.replace"), 409);
      else ensure(view.goal?.present, "GOAL_MISSING", message("goal.missing"), 409);
      ensure(view.controls.includes(action.action), "GOAL_BUSY", message("goal.busy"), 409);
      if (start) return view;
      ensure(view.executionId === initial.executionId, "GOAL_STALE", message("goal.stale"), 409);
      // 未确认的操作不得重放，即使清除后又设置了同一段文字。
      const reserve = () => this.store.put("goalReceipts", { hash, applied: false }, receipt);
      if (action.action === "supplement") {
        ensure(action.executionId === view.executionId && handle?.supplement,
          "GOAL_STALE", message("goal.stale"), 409);
        reserve();
        await handle.supplement(action.text, p.operationId);
      } else if (scope.runtime === "codex") {
        const client = handle instanceof CodexRuntime ? handle : reader!;
        reserve();
        const updated = await client.changeGoal(action);
        if (reader) this.save(id, updated);
      } else {
        // SDK 不支持并行修改同一 transcript。关闭原查询后再在同一原生会话清除。
        ensure(local?.nativeId, "GOAL_UNKNOWN", message("goal.unknown"), 409);
        reserve();
        if (handle) await handle.cancel();
        await clearClaudeGoal(cwd, config, local.nativeId);
        this.save(id, { ...view.goal!, present: false, status: "cleared" });
      }
      this.store.put("goalReceipts", { applied: true }, receipt);
      return this.view(id, scope.runtime);
    } catch (error) {
      if (error instanceof AppError && error.code !== "NATIVE_ERROR") throw error;
      if ((error as any)?.code?.includes("SQLITE")) throw error;
      throw action ? new AppError("GOAL_UNKNOWN", message("goal.unknown"), 409) :
        new AppError("GOAL_UNSUPPORTED", message("goal.unsupported"), 409);
    } finally {
      reader?.close();
    }
  }
}
