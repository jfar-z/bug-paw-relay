import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createApp } from "../src/server/app.js";
import { digest } from "../src/server/security.js";
import { goalCapability, type SessionGoal } from "../src/shared/session-goals.js";
import { availableActions } from "../src/connector/goal-state.js";

/** 页面使用生产构建与真实 HTTP、SSE、SQLite。控制节点回执，原生续轮另由 CLI 协议测试覆盖。 */
for (const runtime of ["codex", "claude"]) {
  test(runtime + " 目标首发、跨设备回读、补充、替换和清除", async ({ page, context, browser }) => {
    page.setDefaultTimeout(8000);
    const codex = runtime === "codex";
    const dir = mkdtempSync(join(tmpdir(), "relay-goals-ui-"));
    const options = { dataDir: dir, publicUrl: "http://127.0.0.1", secureCookie: false, webDir: resolve("dist/web") };
    const { app, service, store } = await createApp(options);
    const phone = await browser.newContext({
      userAgent: "Mozilla/5.0 (Linux; Android 14) Mobile", isMobile: true, hasTouch: true,
      viewport: { width: 320, height: 700 },
    });
    const errors: string[] = [];
    page.on("pageerror", e => errors.push(e.message));
    try {
      service.saveLanguage({ preference: "zh-CN" });
      const env = store.put("environments", {
        approved: true, name: "Goals", roots: [], capabilities: [goalCapability, "file-push-v1", "runtime-options-v1", "session-slash-commands-v1"],
      });
      const directory = { environmentId: env.id, rootId: "r", relativePath: "." };
      const project = service.save("projects", { name: "Project", directories: [directory] });
      const agent = service.save("agents", { name: "Agent" });
      let goal: SessionGoal | null = null;
      let revision = 0;
      let executionId = "";
      let status = "idle";
      const results: { executionId: string; goal: SessionGoal }[] = [];
      const actions: string[] = [];
      function update(next: SessionGoal, state = status) {
        revision++;
        goal = next;
        status = state;
        if (["completed", "cancelled"].includes(state)) results.push({ executionId, goal });
        service.sessionEvent(env.id, { executionId, status, goalRevision: revision, goalChanged: true });
      }
      service.peers.set(env.id, {
        call: async (method: string, data: any) => {
          const action = data.goal;
          if (action) actions.push(action.action);
          if (method === "execution.goalStart") {
            executionId = data.executionId;
            revision++;
            goal = action.action === "set" ? {
              objective: action.objective, status: "active", present: true, tokenBudget: action.tokenBudget,
              tokensUsed: 120, ...(codex ? {} : { iterations: 2, reason: "more tests" }),
            } : { ...goal!, status: "active" };
            status = "running";
            return { status };
          }
          if (method === "execution.cancel") {
            update(goal?.present ? { ...goal, status: codex ? "paused" : "blocked" } : goal!, "cancelled");
            return { status };
          }
          if (method === "session.goal") {
            if (action?.action === "clear") update({ ...goal!, status: "cleared", present: false }, codex ? status : "cancelled");
            if (action?.action === "pause") update({ ...goal!, status: "paused" });
            if (action?.action === "budget") update({ ...goal!, tokenBudget: action.tokenBudget });
            const running = ["running", "waiting"].includes(status) ? status : undefined;
            return { sessionId: data.sessionId, goal, revision, executionId: running && executionId,
              executionStatus: running, controls: availableActions(runtime, goal, running) };
          }
          if (method === "session.history") return data.sessionId === session.id ?
            { events: [], status, goalResults: results, goalRevision: revision || undefined } : { events: [], status: "idle" };
          if (method === "runtime.catalog") return { models: [], defaults: {} };
          if (method === "commands.list") return [];
          return {};
        },
        close() {},
      } as any);
      const binding = { ...directory, agentId: agent.id, projectId: project.id, runtime };
      const session = service.createSession({ ...binding, title: "New" });
      const other = service.createSession({ ...binding, title: "Other" });
      const user = store.put("users", { username: "fixture" }, "owner");
      const cookie = randomUUID();
      store.db.prepare("INSERT INTO auth_sessions VALUES(?,?,?)").run(digest(cookie), user.id, Date.now() + 600000);
      await app.listen({ host: "127.0.0.1", port: 0 });
      const base = "http://127.0.0.1:" + (app.server.address() as { port: number }).port;
      options.publicUrl = base;
      for (const device of [context, phone]) await device.addCookies([{ name: "relay_session", value: cookie, url: base }]);
      const url = base + "/#chat/" + session.id;
      await page.goto(url);
      const input = page.locator(".mention-input textarea");
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const bar = page.locator(".session-goal");
      const dialog = page.getByRole("dialog");
      const objective = "验收 " + "测".repeat(1300);
      async function send(text: string) {
        await input.fill(text);
        await input.press("Enter");
      }
      await send("/goal");
      await expect(dialog.getByText("尚未设置目标。")).toBeVisible();
      await expect(dialog.locator("textarea")).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      expect(actions).toHaveLength(0);
      expect(store.list("sessions")).toHaveLength(2);
      await send("/goal " + "验".repeat(4001));
      await expect(page.getByText(/4,000/)).toBeVisible();
      await expect(input).toHaveValue("/goal " + "验".repeat(4001));
      await input.fill("draft");
      await button("目标").click();
      await dialog.locator("textarea").fill(objective);
      if (codex) {
        await dialog.getByLabel("Token 预算").fill("0");
        await button("设置并开始").click();
        await expect(dialog.getByText(/请输入正整数/)).toBeVisible();
        await dialog.getByLabel("Token 预算").fill("200");
        await button("设置并开始").dblclick();
        await expect(input).toHaveValue("draft");
      } else {
        await expect(dialog.getByLabel("Token 预算")).toHaveCount(0);
        await button("取消").click();
        await expect(button("目标")).toBeFocused();
        await expect(input).toHaveValue("draft");
        await send("/goal " + objective);
      }
      await expect(bar).toContainText("目标进行中");
      await expect(button("停止")).toBeEnabled();
      expect(actions).toEqual(["set"]);
      await page.reload();
      await expect(bar).toContainText("目标进行中");
      await send("/goal");
      await expect(bar.locator(".goal-text").first()).toHaveText(objective);
      await send("keep tests");
      await expect(page.getByText(/补充要求已交给/)).toBeVisible();
      expect(actions).toEqual(["set", "supplement"]);
      function current(): SessionGoal {
        if (!goal) throw Error("missing native goal");
        return goal;
      }
      update(current(), "waiting");
      await expect(bar).toContainText("请先处理审批");
      await send("cannot answer");
      await expect(input).toHaveValue("cannot answer");
      await expect(page.getByText(/当前执行无法接收/).first()).toBeVisible();
      expect(actions).toHaveLength(2);
      update(current(), "running");
      await expect(bar).not.toContainText("请先处理审批");
      if (codex) {
        await button("暂停目标").click();
        await expect(bar).toContainText("当前轮仍在执行");
        update({ ...current(), status: "budgetLimited", tokensUsed: 200 }, "completed");
        await expect(bar).toContainText("已达 Token 预算");
        await button("调整预算").click();
        await dialog.getByLabel("Token 预算").fill("400");
        await button("保存").click();
        await button("恢复目标").click();
        await expect(bar).toContainText("目标进行中");
        await expect(bar).toContainText("400");
      } else {
        await expect(button("暂停目标")).toHaveCount(0);
        await expect(bar).toContainText("more tests");
        await send("/goal pause");
        await expect(page.getByText(/此运行时不支持/)).toBeVisible();
        expect(actions).toHaveLength(2);
      }
      service.saveLanguage({ preference: "en" });
      const mobile = await phone.newPage();
      mobile.on("pageerror", e => errors.push(e.message));
      await mobile.goto(url);
      await expect(mobile.locator(".session-goal summary")).toContainText("Goal in progress");
      await mobile.locator(".session-goal summary").tap();
      await expect(mobile.locator(".goal-text").first()).toHaveText(objective);
      for (const theme of ["light", "dark", "bug"]) {
        await mobile.evaluate(value => document.documentElement.dataset.theme = value, theme);
        expect(await mobile.locator(".session-composer-toolbar").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        await expect(mobile.getByRole("button", { name: "Stop", exact: true })).toBeInViewport();
        await mobile.screenshot({ path: ".vibe/goals/" + runtime + "-" + theme + ".png" });
      }
      const mobileDraft = mobile.locator(".mention-input textarea");
      await mobile.setViewportSize({ width: 320, height: 390 });
      await mobileDraft.fill("/goal clear");
      await mobileDraft.press("Enter");
      await expect(mobileDraft).toHaveValue("/goal clear\n");
      await expect(mobile.getByRole("button", { name: "Stop", exact: true })).toBeInViewport();
      expect(await mobile.evaluate(async () => !!(await navigator.serviceWorker.ready).active)).toBe(true);
      await phone.setOffline(true);
      await expect(mobile.getByText(/Goal details may be outdated/)).toBeVisible();
      await phone.setOffline(false);
      await expect(mobile.getByText(/Goal details may be outdated/)).toHaveCount(0);
      expect(actions).not.toContain("clear");
      await mobile.goto(base + "/#chat/" + other.id);
      await expect(mobile.locator(".session-goal")).toHaveCount(0);
      await mobile.close();
      service.saveLanguage({ preference: "zh-CN" });
      await button("停止").click();
      await expect(button("停止")).toHaveCount(0);
      await expect(page.getByText(/再次发送消息可能/)).toBeVisible();
      await send("/goal replacement");
      await expect(dialog.getByText(objective)).toBeVisible();
      await button("取消").click();
      expect(current().objective).toBe(objective);
      await expect(input).toHaveValue("/goal replacement");
      await input.press("Enter");
      await button("替换并开始").click();
      await expect(bar).toContainText("replacement");
      await expect(button("停止")).toBeEnabled();
      await send("/goal off");
      if (!codex) {
        await expect(dialog.getByText(/先中断 Claude Code/)).toBeVisible();
        await dialog.getByRole("button", { name: "清除目标" }).click();
      } else {
        await expect(bar).toContainText("目标已手动清除");
        await button("停止").click();
      }
      await expect(bar).toHaveCount(0);
      expect(actions.filter(a => a === "clear")).toHaveLength(1);
      await page.locator(".goal-history summary").click();
      await expect(page.locator(".goal-history")).toContainText(objective);
      await expect(page.getByText("目标已达成")).toHaveCount(0);

      // 服务端已经受理，但丢弃浏览器看到的响应。刷新和重连都只能读回，不能自动重投。
      await page.route("**/api/sessions/*/goal", async route => {
        if (route.request().method() !== "POST") return route.continue();
        await route.fetch();
        await route.abort();
      });
      const previous = actions.length;
      await send("/goal verify lost reply");
      await expect(page.getByText(/原生操作结果待确认/)).toBeVisible();
      await expect(input).toHaveValue("/goal verify lost reply");
      await expect(bar).toContainText("verify lost reply");
      await page.reload();
      await expect(bar).toContainText("verify lost reply");
      expect(actions.slice(previous)).toEqual(["set"]);
      await page.unroute("**/api/sessions/*/goal");
      update({ ...current(), status: codex ? "complete" : "impossible", present: codex }, "completed");
      await expect(bar).toContainText(codex ? "目标已达成" : "目标无法达成");
      await expect(button("停止")).toHaveCount(0);
      await bar.locator("summary").click();
      await button("编辑目标").click();
      await dialog.locator("textarea").fill("stale page");
      update({ ...current(), present: true, objective: "another device", status: "blocked" });
      await expect(bar).toContainText("another device");
      await dialog.getByRole("button", { name: /并开始/ }).click();
      await expect(dialog.getByText(/目标或执行已变化/)).toBeVisible();
      await expect(dialog.locator("textarea")).toHaveValue("stale page");
      await button("取消").click();
      expect(actions.slice(previous)).toEqual(["set"]);
      store.put("environments", { capabilities: [] }, env.id);
      await page.reload();
      await button("目标").click();
      await expect(page.getByText(/请先升级环境连接器以使用目标模式/)).toBeVisible();
      store.put("environments", { capabilities: [goalCapability, "session-slash-commands-v1"] }, env.id);
      store.db.prepare("UPDATE executions SET item_id=? WHERE id=?").run(randomUUID(), executionId);
      await page.reload();
      await expect(input).toBeVisible();
      await expect(button("目标")).toHaveCount(0);
      await send("/goal forbidden");
      await expect(page.getByText(/目标仅适用于普通环境会话/)).toBeVisible();
      expect(actions.slice(previous)).toEqual(["set"]);
      expect(errors).toEqual([]);
    } finally {
      await phone.close();
      await page.close();
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
