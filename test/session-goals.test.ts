import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import Fastify from "fastify";
import { useInstalledClaudeSdk } from "./claude-sdk-fixture.js";
import { Engine } from "../src/connector/engine.js";
import { ConnectorStore } from "../src/connector/store.js";
import { claudeEvaluation } from "../src/connector/goal-state.js";
import { Store } from "../src/server/store.js";
import { Service } from "../src/server/service.js";
import { Vault } from "../src/server/security.js";
import { manualSend, manualSendSchema, sessionGoal } from "../src/server/slash-commands.js";
import { goalCommand, goalCapability, parseGoal } from "../src/shared/session-goals.js";
import { claudeCatalog } from "../src/connector/slash-commands.js";

useInstalledClaudeSdk();

test("目标保留字、能力、预算、长度和原生清除证据", () => {
  for (const alias of ["cancel", "reset", "none", "clear", "stop", "off", "OFF"]) {
    assert.equal(goalCommand(alias).action, "clear");
    assert.throws(() => parseGoal({ action: "set", revision: 0, objective: alias }, "claude"));
  }
  for (const action of ["pause", "resume"])
    assert.throws(() => parseGoal({ action, revision: 0 }, "claude"), { code: "GOAL_UNSUPPORTED" });
  for (const tokenBudget of [0, 1.1, -1, Number.MAX_SAFE_INTEGER + 1])
    assert.throws(() => parseGoal({ action: "budget", revision: 0, tokenBudget }, "codex"));
  const set = { action: "set", revision: 0, objective: "验".repeat(4000) };
  assert.doesNotThrow(() => parseGoal(set, "claude"));
  for (const objective of [" ", set.objective + "证", "resume", "pause"])
    assert.throws(() => parseGoal({ ...set, objective }, "claude"));
  assert.deepEqual(claudeCatalog([{ name: "goal", description: "project", argumentHint: "" }]), []);
  const evidence = { type: "goal_status", condition: "test", met: true };
  assert.equal(claudeEvaluation(null, { ...evidence, sentinel: true })?.status, "unknown");
  assert.equal(claudeEvaluation(null, { ...evidence, failed: true })?.status, "impossible");
});

/** 真 CLI + 隔离 HTTP 协议端点，未向真实模型发送请求。 */
for (const runtime of ["codex", "claude"]) {
  test(runtime + " 目标跨轮、原生统计、回执防重、历史及范围隔离", { timeout: 60000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), "relay-goal-"));
    const home = join(dir, "home");
    mkdirSync(home);
    const server = new Store(":memory:");
    const local = new ConnectorStore(":memory:");
    const service = new Service(server, new Vault(dir));
    const endpoint = Fastify();
    const env = server.put("environments", { approved: true, capabilities: [goalCapability] });
    const directory = { environmentId: env.id, relativePath: ".", rootId: "r" };
    const project = server.put("projects", { directories: [directory] });
    const scope = { ...directory, projectId: project.id, runtime };
    const session = server.put("sessions", { ...scope, title: "Test", permission: "ask", status: "idle" });
    const objective = "verify " + randomUUID();
    let requests = 0;
    let evaluations = 0;
    let hold = false;
    let supplementSeen = false;
    let impossible = false;
    let badEvaluation = false;
    const prompts: string[] = [];
    endpoint.post("/*", async (req, reply) => {
      const body = req.body as any;
      const evaluating = body.output_config?.format?.json_schema || body.output_config?.format?.schema?.properties?.ok;
      if (!evaluating && JSON.stringify(body.messages || body.input).includes("keep tests")) supplementSeen = true;
      if (evaluating) evaluations++;
      else requests++;
      while (hold && !reply.raw.destroyed) await wait(10);
      if (reply.raw.destroyed) return;
      const id = randomUUID();
      const text = evaluating && !badEvaluation ? JSON.stringify({ ok: !impossible && evaluations > 1,
        reason: impossible ? "impossible" : evaluations > 1 ? "verified" : "not yet", impossible }) : "ok";
      const usage = { input_tokens: 120, output_tokens: 20, total_tokens: 140 };
      const interaction = !evaluating && prompts.shift();
      const question = interaction === "question";
      const options = [{ label: "A", description: "Alpha" }, { label: "B", description: "Beta" }];
      const input = question ? { questions: [{
        header: "Test", question: "Choose", options, ...(runtime === "codex" ? { id: "choice" } : { multiSelect: false }),
      }] } : runtime === "codex" ? {
        cmd: "printf approved", sandbox_permissions: "require_escalated", justification: "Approval test",
      } : { file_path: join(dir, interaction + ".txt"), content: "test" };
      const call = interaction === "finish" ? {
        id, type: "function_call", call_id: id, name: "update_goal",
        ...(body.tools.some((tool: any) => tool.name === "goals") ? { namespace: "goals" } : {}),
        arguments: JSON.stringify({ status: "complete" }), status: "completed",
      } : { id, type: "function_call", call_id: id, name: question ? "request_user_input" : "exec_command",
        arguments: JSON.stringify(input), status: "completed" };
      const frames = interaction ? runtime === "codex" ? [
        { type: "response.created", response: { id } },
        { type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "", status: "in_progress" } },
        { type: "response.output_item.done", output_index: 0, item: call },
        { type: "response.completed", response: { id, usage, output: [call] } },
      ] : [
        { type: "message_start", message: { id, type: "message", role: "assistant", model: body.model, usage, content: [], stop_reason: null } },
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name: question ? "AskUserQuestion" : "Write", input: {} } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage },
        { type: "message_stop" },
      ] : runtime === "codex" ? [
        { type: "response.created", response: { id } },
        { type: "response.output_item.done", item: { id, type: "message", role: "assistant", content: [{ type: "output_text", text }] } },
        { type: "response.completed", response: { id, usage } },
      ] : [
        { type: "message_start", message: { id, type: "message", role: "assistant", model: body.model, usage, content: [], stop_reason: null } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage },
        { type: "message_stop" },
      ];
      return reply.type("text/event-stream").send(frames.map(f => "event: " + f.type + "\ndata: " + JSON.stringify(f) + "\n\n").join(""));
    });
    const baseUrl = await endpoint.listen({ host: "127.0.0.1", port: 0 });
    const config = { roots: [{ id: "r", path: dir }], [runtime]: {
      home, apiKey: randomUUID(), baseUrl, model: runtime === "codex" ? "gpt-5.4" : "claude-sonnet-4-6",
    } };
    const engine = new Engine(local, () => config, (method, data) => {
      if (method === "execution.event") service.sessionEvent(env.id, data);
    }, async () => ({}));
    t.after(async () => {
      hold = false;
      engine.close();
      await endpoint.close();
      server.close();
      local.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    });
    service.peers.set(env.id, engine as any);
    const get = () => sessionGoal(service, session.id);
    const act = (action: string, revision: number, fields = {}) =>
      sessionGoal(service, session.id, { operationId: randomUUID(), action, revision, ...fields });
    const until = async (predicate: () => boolean) => {
      for (let i = 0; i < 500 && !predicate(); i++) await wait(20);
      assert.ok(predicate(), JSON.stringify(local.list("localExecutions").map(e => [e.status, e.goalResult])));
    };
    const ended = () => ["completed", "failed", "cancelled"].includes(server.get("sessions", session.id).status);
    assert.equal((await get()).goal, null);
    assert.equal(requests, 0);
    assert.equal(local.list("localSessions").length, 0);
    const first = { operationId: randomUUID(), action: "set", revision: 0, objective,
      ...(runtime === "codex" ? { tokenBudget: 250 } : {}) };
    const started = await sessionGoal(service, session.id, first);
    service.peers.delete(env.id);
    await assert.rejects(get(), { code: "OFFLINE" });
    await assert.rejects(act("clear", 0), { code: "OFFLINE" });
    service.peers.set(env.id, engine as any);
    assert.equal((await sessionGoal(service, session.id, first)).executionId, started.executionId);
    await until(ended);
    const current = await get();
    assert.equal(current.goal?.objective, objective);
    assert.equal(current.goal.status, runtime === "codex" ? "budgetLimited" : "complete");
    assert.equal(requests, 2);
    assert.ok(current.goal.tokensUsed > 0);
    assert.equal((await service.sessionHistory(session.id)).goalResults[0].goal.status, current.goal.status);
    for (const table of ["entities", "operations", "executions"])
      assert.equal(JSON.stringify(server.db.prepare("SELECT * FROM " + table).all()).includes(objective), false);
    await assert.rejects(act("clear", 0), { code: "GOAL_STALE" });
    if (runtime === "claude") {
      assert.equal(current.goal.reason, "verified");
      assert.equal(current.goal.iterations, 2);
      impossible = true;
      await manualSend(service, session.id, manualSendSchema.parse({
        message: "/goal new task", revision: current.revision, operationId: randomUUID(),
      }));
      await until(ended);
      assert.equal((await get()).goal.status, "impossible");
    } else {
      await assert.rejects(act("set", current.revision, { objective: "other" }), { code: "GOAL_REPLACE" });
      const adjusted = await act("budget", current.revision, { tokenBudget: 2000 });
      assert.equal(adjusted.goal.tokensUsed, current.goal.tokensUsed);
      assert.ok(adjusted.controls.includes("resume"), JSON.stringify(adjusted));
      hold = true;
      await act("resume", adjusted.revision);
      await until(() => requests === 3);
      const active = await get();
      assert.equal(active.goal.status, "active");
      const paused = await act("pause", active.revision);
      assert.equal(paused.goal.status, "paused");
      assert.equal(paused.executionStatus, "running");
      hold = false;
      await until(ended);
      assert.equal(requests, 3);
    }
    const prior = await get();
    hold = true;
    const stopCount = requests;
    const toStop = await act("set", prior.revision, { objective: "interrupt", replace: true });
    await until(() => requests > stopCount);
    const pending = await get();
    if (runtime === "claude") {
      const sending = act("supplement", pending.revision, { text: "keep tests", executionId: toStop.executionId });
      await wait(180);
      hold = false;
      await sending;
      await until(ended);
      assert.equal(supplementSeen, true);
    } else {
      await engine.call("execution.cancel", { executionId: toStop.executionId });
      await until(ended);
      hold = false;
      assert.equal((await get()).goal.status, "paused");
      assert.equal(requests, stopCount + 1);
    }
    const before = await get();
    const count = requests;
    hold = true;
    const run = await act("set", before.revision, { objective: "last task", replace: true });
    await until(() => requests > count);
    const active = await get();
    assert.equal(active.goal.status, "active");
    assert.equal(active.executionId, run.executionId);
    if (runtime === "codex")
      await act("supplement", active.revision, { text: "keep tests", executionId: run.executionId });
    const clear = { operationId: randomUUID(), action: "clear", revision: active.revision };
    assert.equal((await sessionGoal(service, session.id, clear)).goal.status, "cleared");
    assert.equal((await sessionGoal(service, session.id, clear)).goal.status, "cleared");
    hold = false;
    await until(ended);
    assert.equal((await get()).goal.status, "cleared");
    const plainCount = requests;
    await service.send(session.id, randomUUID(), "plain text");
    await until(ended);
    assert.equal(requests, plainCount + 1);
    const cleared = await get();
    assert.equal(cleared.goal.status, "cleared");
    const order = ["allow", "question", "deny"];
    prompts.push(...order);
    const interactive = await act("set", cleared.revision, {
      objective: "ask and verify", ...(runtime === "codex" ? { tokenBudget: 800 } : {}),
    });
    const executionId = interactive.executionId;
    for (const kind of order) {
      await until(() => local.get("localExecutions", executionId).status === "waiting");
      const waiting = await get();
      assert.equal(waiting.executionStatus, "waiting");
      await assert.rejects(act("supplement", waiting.revision, { executionId, text: "not an answer" }), { code: "GOAL_BUSY" });
      const [item] = local.get("localExecutions", executionId).interactions;
      const answer = kind === "question" ? {
        answers: [{ questionId: item.question.questions[0].id, optionIds: ["0"] }],
      } : { allow: kind === "allow" };
      await engine.call("interaction.answer", { executionId, interactionId: item.id, answer });
    }
    await until(ended);
    assert.equal(local.get("localExecutions", executionId).questionRecords[0].status, "answered");
    const previous = await get();
    if (runtime === "codex") {
      prompts.push("", "finish");
      const count = requests;
      await act("set", previous.revision, { objective: "finish", replace: true, tokenBudget: 750 });
      await until(ended);
      const completed = await get();
      assert.equal(completed.goal.status, "complete");
      assert.equal(requests, count + 3);
      // 已达成时原进程仍持有写权限。清除当前目标不能覆盖历史达成记录或发起新一轮。
      assert.equal(completed.executionId, undefined);
      const result = await manualSend(service, session.id, manualSendSchema.parse({
        message: "/goal clear", revision: completed.revision, operationId: randomUUID(),
      }));
      assert.equal(result.goal.status, "cleared");
      assert.equal(result.executionId, undefined);
      assert.equal((await get()).goal.present, false);
      assert.equal((await service.sessionHistory(session.id)).goalResults.at(-1).goal.status, "complete");
      assert.equal(requests, count + 3);
    } else {
      badEvaluation = true;
      await act("set", previous.revision, { objective: "broken evaluation", replace: true });
      await until(ended);
      const error = await get();
      assert.equal(error.goal.status, "error");
      assert.ok(error.goal.reason);
      const count = requests;
      hold = true;
      const stop = await act("set", error.revision, { objective: "stop me", replace: true });
      await until(() => requests > count);
      await engine.call("execution.cancel", { executionId: stop.executionId });
      hold = false;
      await until(ended);
      const retained = await get();
      assert.equal(retained.goal.present, true);
      assert.equal(retained.goal.objective, "stop me");
      assert.equal(requests, count + 1);
      assert.equal((await act("clear", retained.revision)).goal.status, "cleared");
    }
    const other = server.put("sessions", { ...scope, status: "idle", title: "other" });
    assert.equal((await sessionGoal(service, other.id)).goal, null);
    assert.equal(local.findBy("localSessions", "id", other.id).length, 0);
    server.put("environments", { capabilities: [] }, env.id);
    await assert.rejects(get(), { code: "CONNECTOR_UPGRADE" });
    server.put("environments", { capabilities: [goalCapability] }, env.id);
    server.db.prepare("UPDATE executions SET item_id=? WHERE id=?").run(randomUUID(), started.executionId);
    await assert.rejects(get(), { code: "GOAL_SCOPE" });
    await assert.rejects(act("set", 0, { objective }), { code: "GOAL_SCOPE" });
    local.put("localExecutions", { workflow: { itemId: randomUUID() } }, started.executionId);
    await assert.rejects(engine.call("session.goal", { ...scope, sessionId: session.id }), { code: "GOAL_SCOPE" });
  });
}
