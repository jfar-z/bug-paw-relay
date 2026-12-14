import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import type { SessionGoal, GoalAction } from "../shared/session-goals.js";
import { claudeTranscript } from "./claude-terminal.js";

export function codexGoal(value: any): SessionGoal {
  const { objective, status, tokensUsed, timeUsedSeconds, tokenBudget } = value;
  return { objective, status, tokensUsed, timeUsedSeconds, tokenBudget, present: true };
}

/** Claude 手动清除的哨兵同样标记 met，只有正常评估记录可以证明达成。 */
export function claudeEvaluation(previous: SessionGoal | null, row: any): SessionGoal | null {
  if (row?.type !== "goal_status" || typeof row.condition !== "string") return previous;
  const objective = row.condition;
  if (row.sentinel) {
    if (row.met) return { ...previous, objective, present: false, status: "unknown" };
    return { objective, present: true, status: "active" };
  }
  const status = row.failed === true ? "impossible" : row.met === true ? "complete"
    : row.met === false ? "active" : "unknown";
  return {
    objective, present: status === "active", status,
    iterations: row.iterations ?? (row.met === false ? (previous?.iterations ?? 0) + 1 : undefined),
    reason: row.reason, tokensUsed: row.tokens,
    timeUsedSeconds: row.durationMs == null ? undefined : row.durationMs / 1000,
  };
}

/** 当前 SDK 的普通查询流可能省略 active_goal。只读取绑定原生 UUID 的主线评估附件。 */
export async function readClaudeGoal(nativeId: string, home?: string) {
  const file = await claudeTranscript(nativeId, home);
  if (!file) return undefined;
  let goal: SessionGoal | null = null;
  const lines = createInterface({ input: createReadStream(file, "utf8"), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.includes("goal_status") && !line.includes("local_command")) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      // CLI 正在追加的末行可能还不完整，等待下次回读。
      continue;
    }
    if (row.sessionId !== nativeId || row.isSidechain) continue;
    if (row.type === "attachment") goal = claudeEvaluation(goal, row.attachment);
    if (goal && !goal.present && goal.status === "unknown" &&
        row.type === "system" && row.subtype === "local_command" &&
        row.commandRun?.command === "goal" && row.commandRun.args === "clear")
      goal.status = "cleared";
  }
  return goal;
}

export function availableActions(runtime: string, goal: SessionGoal | null, running?: string) {
  const actions: GoalAction["action"][] = [];
  if (!running) actions.push("set");
  if (!goal?.present || running === "stopping" || running === "starting") return actions;
  actions.push("clear");
  if (runtime === "codex" && goal.status !== "complete") {
    actions.push("budget");
    if (goal.status === "active") actions.push("pause");
    else if (!running && (goal.status !== "budgetLimited" || !goal.tokenBudget ||
      (goal.tokensUsed != null && goal.tokensUsed < goal.tokenBudget))) actions.push("resume");
  }
  if (running === "running" && goal.status === "active") actions.push("supplement");
  return actions;
}
