import { test, expect, type Locator } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { digest } from "../src/server/security.js";
import { createApp } from "../src/server/app.js";
import { checkSelectedSession } from "./brand-browser.js";
import { changeServerLanguage } from "./browser-language.js";
import { commandCapability } from "../src/shared/slash-commands.js";

/** 两类会话的草稿均随内容伸缩，超出上限只滚动正文。 */
async function checkComposer(input: Locator, limit: number) {
  await expect(input).toHaveCSS("resize", "none");
  const height = () => input.evaluate((node) => node.clientHeight);
  const initial = await height();
  await input.fill("第一行\n第二行\n第三行\n第四行");
  expect(await height()).toBeGreaterThan(initial);
  expect(await height()).toBeLessThan(limit);
  await input.fill("一段自动换行的长文本".repeat(300));
  expect(await height()).toBe(limit);
  // 长草稿达到上限后，快捷键仍应在输入框外的下方居中显示。
  const hint = input.page().locator(".composer + .footnote");
  await expect(hint).toHaveText("Enter 发送 · Shift / Ctrl / ⌘ + Enter 换行");
  await expect(hint).toHaveCSS("text-align", "center");
  await expect(hint).toBeInViewport({ ratio: 1 });
  expect(await hint.evaluate((node) =>
    node.getBoundingClientRect().top >= node.previousElementSibling!.getBoundingClientRect().bottom
  )).toBe(true);
  await input.evaluate((node) => { node.scrollTop = 80; });
  expect(await input.evaluate((node) => node.scrollTop)).toBe(80);
  await input.clear();
  expect(await height()).toBe(initial);
}

/** 隔离索引验证跨页跳转、草稿保留、键盘返回和手机泳道定位。 */
test("快速跳转、专注阅读、筛选与阶段定位", async ({ page, context }) => {
  const dir = await mkdtemp(join(tmpdir(), "relay-nav-"));
  const options = {
    dataDir: dir,
    publicUrl: "http://127.0.0.1",
    webDir: resolve("dist/web"),
    secureCookie: false,
  };
  const { app, store, service } = await createApp(options);
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  try {
    const cookie = randomUUID();
    store.put("users", { username: "fixture" }, "owner");
    store.db
      .prepare("INSERT INTO auth_sessions VALUES(?,?,?)")
      .run(digest(cookie), "owner", Date.now() + 600000);
    const env = store.put("environments", {
      name: "Linux",
      approved: true,
      roots: [],
    });
    service.peers.set(env.id, {
      call: async () => ({ events: [], interactions: [] }),
      close: () => {},
    } as any);
    const directory = {
      environmentId: env.id,
      rootId: "root",
      relativePath: ".",
    };
    const project = service.save("projects", {
      name: "Ocean",
      directories: [directory],
    });
    const session = service.createSession({
      title: "Frontend",
      projectId: project.id,
      ...directory,
      runtime: "codex",
      agentId: service.save("agents", { name: "Example" }).id,
    });
    const done = randomUUID();
    const board = service.save("boards", {
      name: "Delivery",
      projectId: project.id,
      stages: [
        {
          id: randomUUID(),
          name: "构思",
          fixedRole: "start",
          type: "human",
          targets: [done],
        },
        { id: randomUUID(), name: "评审", type: "human", targets: [done] },
        { id: done, name: "完成", type: "done", targets: [] },
      ],
    });
    const url = (options.publicUrl = await app.listen({
      host: "127.0.0.1",
      port: 0,
    }));
    await context.addCookies([{ name: "relay_session", value: cookie, url }]);
    await page.goto(url);
    const draft = page.locator(".composer textarea");
    await checkComposer(draft, 240);
    await draft.fill("Review");
    await page.locator(".suggest").first().click();
    await expect(draft).toBeFocused();
    await expect(draft).toHaveValue(/^Review\n.+/);
    await button("隐藏会话列表").click();
    await expect(page.locator(".session-list")).toBeHidden();
    await button("显示会话列表").click();
    await expect(page.locator(".session-list")).toBeVisible();

    await button("快速跳转").click();
    const search = page.getByRole("dialog").getByRole("combobox");
    await expect(search).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("option", { selected: true })).toHaveText(
      "会话",
    );
    await page.keyboard.press("Escape");
    await expect(button("快速跳转")).toBeFocused();
    await expect(draft).toHaveValue(/^Review\n.+/);
    await page.keyboard.press("Control+k");
    await search.fill("ocean front");
    await expect(page.getByRole("option")).toHaveCount(1);
    await search.press("Enter");
    await expect(page).toHaveURL(url + "/#chat/" + session.id);
    await page.setViewportSize({ width: 390, height: 640 });
    await checkComposer(page.locator(".mention-input textarea"), 192);
    await page.setViewportSize({ width: 1440, height: 1000 });
    const sessionSearch = page.getByPlaceholder("搜索会话", { exact: true });
    await sessionSearch.fill("FRONT");
    await expect(page.locator(".session-entry strong")).toBeVisible();
    await button("清空搜索").click();
    await expect(sessionSearch).toBeFocused();
    await expect(sessionSearch).toHaveValue("");
    await page.keyboard.press("Control+k");
    await search.fill("看板");
    await search.press("Enter");
    await button("仅待处理").click();
    await expect(page.locator(".board-card")).toHaveCount(0);
    await button("清除筛选").click();
    await page.getByPlaceholder("搜索看板或项目").fill("oCeAn");
    await expect(page.locator(".board-card")).toHaveCount(1);
    await page.setViewportSize({ width: 320, height: 640 });
    await button("快速跳转").click();
    await search.fill("delivery");
    await page.getByRole("option").click();
    await expect(page).toHaveURL(url + "/#board/" + board.id);
    await button("定位阶段").click();
    await page.getByRole("menuitem").last().click();
    const last = page.locator(".column-items").last();
    await expect(last).toBeFocused();
    await expect(last).toBeInViewport({ ratio: 0.9 });
    expect(
      await page
        .locator(".content")
        .evaluate((node) => node.scrollWidth - node.clientWidth),
    ).toBe(0);
    service.saveLanguage({ preference: "en" });
    await page.reload();
    await button("Quick switch").click();
    await search.fill("no matches at all");
    await expect(page.getByRole("dialog")).toContainText("No matches");
    await search.fill("Ocean");
    await expect(page.getByRole("option")).toHaveCount(2);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

/** 跨项目近期活动与深链共用侧栏定位，置顶及手动折叠不受轮询影响。 */
test("近期活动、跨页定位与置顶例外", async ({ page, context }) => {
  const dir = await mkdtemp(join(tmpdir(), "relay-recent-"));
  const options = {
    dataDir: dir,
    publicUrl: "http://127.0.0.1",
    webDir: resolve("dist/web"),
    secureCookie: false,
  };
  const { app, store, service } = await createApp(options);
  try {
    const cookie = randomUUID();
    store.put("users", { username: "fixture" }, "owner");
    store.db.prepare("INSERT INTO auth_sessions VALUES(?,?,?)")
      .run(digest(cookie), "owner", Date.now() + 600000);
    const env = store.put("environments", { name: "Linux", approved: true, roots: [] });
    const projects = Array.from({ length: 24 }, (_, i) =>
      store.put("projects", { name: "项目 " + (i + 1), directories: [] }));
    service.saveSessionProjectOrder(projects.map(p => p.id));
    const names = ["排查看板更新延迟", "调整首页导航", "同步项目文档", "梳理移动端反馈".repeat(16), "回归登录流程", "确认版本计划", "旧会话", "已归档"];
    const sessions = names.map((title, i) => store.put("sessions", {
      title, projectId: projects[23 - i].id, environmentId: env.id,
      runtime: i % 2 ? "claude" : "codex", status: i ? "completed" : "running",
      pinOrder: i === 1 ? 1 : null, archived: i === 7,
      lastUserMessageAt: new Date(Date.UTC(2026, 10, i === 7 ? 30 : 20 - i)).toISOString(),
    }));
    const url = (options.publicUrl = await app.listen({ host: "127.0.0.1", port: 0 }));
    await context.addCookies([{ name: "relay_session", value: cookie, url }]);
    await page.goto(url + "/#chat");
    const recent = page.getByRole("region", { name: "近期活动" });
    await expect(recent.locator(".resume-copy strong")).toHaveText(names.slice(0, 6));
    await expect(recent).toContainText("项目 24 · Linux");
    await page.screenshot({ path: ".vibe/recent-desktop.png", animations: "disabled" });
    await recent.getByRole("button", { name: "管理项目与目录" }).click();
    await expect(page.getByRole("dialog", { name: "项目管理" })).toBeVisible();
    await page.keyboard.press("Escape");
    const target = page.locator("#session-row-" + sessions[0].id);
    const group = page.locator(".project-group").last();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await recent.locator(".resume-session").first().press("Enter");
    await expect(page).toHaveURL(url + "/#chat/" + sessions[0].id);
    await expect(group).toHaveAttribute("open", "");
    await expect(target).toBeInViewport({ ratio: 0.99 });
    // 自动定位到首条会话时，只有会话常驻高亮，项目用文件夹表示开合。
    const heading = group.locator("summary");
    const transparent = "rgba(0, 0, 0, 0)";
    await expect(heading.locator(".project-folder-open")).toBeVisible();
    await expect(heading.locator(".project-folder-closed")).toBeHidden();
    await heading.hover();
    await expect(heading).not.toHaveCSS("background-color", transparent);
    await checkSelectedSession(target);
    await expect(heading).toHaveCSS("background-color", transparent);
    const pinned = page.locator(".session-entry:visible").filter({ hasText: names[1] });
    await pinned.locator("strong").hover();
    await expect(pinned).not.toHaveCSS("background-color", transparent);
    await heading.click();
    await expect(heading.locator(".project-folder-closed")).toBeVisible();
    await expect(heading.locator(".project-folder-open")).toBeHidden();
    await page.waitForResponse(r => r.url().endsWith("/api/state/query"));
    await expect(group).not.toHaveAttribute("open");
    await page.goto(url + "/#workbench");
    await page.getByRole("button", { name: "快速跳转", exact: true }).click();
    const search = page.getByRole("dialog").getByRole("combobox");
    await search.fill(names[1]);
    await page.getByRole("option").click();
    await expect(page.locator(".session.active")).toHaveText(names[1]);
    await expect(page.locator(".project-group[open]")).toHaveCount(0);
    await page.goto(url + "/#workbench");
    await page.locator(".recent-title").filter({ hasText: names[0] }).click();
    await expect(target).toBeInViewport({ ratio: 0.99 });
    await expect(group).toHaveAttribute("open", "");
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto(url + "/#chat");
    await expect(recent).toBeVisible();
    await expect(page.locator(".session-list")).toBeHidden();
    await page.screenshot({ path: ".vibe/recent-phone.png", animations: "disabled" });
    await recent.getByText(names[0]).click();
    await expect(page.locator(".chat-heading h2")).toHaveText(names[0]);
    await expect(group).toHaveAttribute("open", "");
    await expect(page.locator(".session-list")).toBeHidden();
    await page.getByRole("button", { name: "会话列表", exact: true }).click();
    await expect(target.locator(".session")).toBeFocused();
    await expect(target).toBeInViewport({ ratio: 0.99 });
    await page.keyboard.press("Escape");
    service.saveLanguage({ preference: "en" });
    await page.goto(url + "/#chat");
    await page.reload();
    await expect(page.getByRole("heading", { name: "Recent activity" })).toBeVisible();
    for (const theme of ["light", "dark", "bug"]) {
      await page.locator("html").evaluate((el, t) => el.dataset.theme = t, theme);
      // 工作台与近期活动共用工作区底色，列表卡片独立保留表面色。
      const workspace = await page.locator("body").evaluate(el => getComputedStyle(el).backgroundColor);
      await expect(page.locator(".chat")).toHaveCSS("background-color", workspace);
      if (theme === "dark") {
        expect(workspace).toBe("rgb(22, 27, 32)");
        await expect(page.locator(".session-recent-list")).toHaveCSS("background-color", "rgb(35, 43, 48)");
      }
      await page.screenshot({ path: ".vibe/recent-en-" + theme + ".png", animations: "disabled" });
      expect(await page.locator(".session-landing").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
  } finally {
    await page.close();
    // 路由切换后测试服务可能仍有流式连接，关闭本用例独占的 HTTP 连接。
    app.server.closeAllConnections();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test.describe("触屏电脑回车发送", () => {
  test.use({
    hasTouch: true,
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130 Safari/537.36",
  });

  testMessageSend("工作台和环境会话的组合键换行，单按回车发送");
});

test.describe("移动端回车编辑", () => {
  test.use({
    isMobile: true,
    hasTouch: true,
    userAgent: "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130 Mobile Safari/537.36",
    viewport: { width: 390, height: 844 },
  });

  testMessageSend("工作台和环境会话只在轻点发送后提交一条多行消息");
});

/** 用真实会话接口核对发送次数和原文，只替换模型执行与环境对端。 */
function testMessageSend(title: string) {
  test(title, async ({ page, context, isMobile }) => {
    const dir = await mkdtemp(join(tmpdir(), "relay-mobile-send-"));
    const options = {
      dataDir: dir,
      publicUrl: "http://127.0.0.1",
      webDir: resolve("dist/web"),
      secureCookie: false,
    };
    const { app, service, store, workbench } = await createApp(options);
    try {
      const cookie = randomUUID();
      store.put("users", { username: "fixture" }, "owner");
      store.db.prepare("INSERT INTO auth_sessions VALUES(?,?,?)")
        .run(digest(cookie), "owner", Date.now() + 600000);
      service.save("models", {
        name: "Example", model: "fixture", protocol: "responses",
        baseUrl: "https://example.invalid/v1", apiKey: randomUUID(), maxTokens: 2048,
      });
      workbench.run = async () => {};
      const env = store.put("environments", {
        name: "Example", approved: true, roots: [],
        capabilities: ["mentions-v1", commandCapability],
      });
      const executions: string[] = [];
      service.peers.set(env.id, {
        call: async (method: string, data: { message: string }) => {
          if (method === "commands.list") return [];
          if (method === "mentions.search")
            return { items: [{ kind: "folder", name: "src", path: "/work/src" }] };
          if (method === "execution.start") {
            executions.push(data.message);
            return { status: "running" };
          }
          return { events: [], status: "idle", interactions: [] };
        },
        close() {},
      } as any);
      const directory = { environmentId: env.id, rootId: "root", relativePath: "." };
      const session = service.createSession({
        ...directory, title: "Example", runtime: "codex",
        projectId: service.save("projects", { name: "Example", directories: [directory] }).id,
        agentId: service.save("agents", { name: "Example" }).id,
      });
      const url = (options.publicUrl = await app.listen({ host: "127.0.0.1", port: 0 }));
      await context.addCookies([{ name: "relay_session", value: cookie, url }]);
      const sent: string[] = [];
      page.on("request", request => {
        if (request.url().endsWith("/send")) sent.push(request.postDataJSON().message);
      });
      for (const route of ["workbench", "chat/" + session.id]) {
        await page.goto(url + "/#" + route);
        const input = page.locator(".composer textarea");
        const hint = page.locator(".composer + .footnote");
        if (!isMobile) {
          await changeServerLanguage(page, "en");
          await expect(hint).toHaveText("Enter to send · Shift / Ctrl / ⌘ + Enter for a new line");
          await changeServerLanguage(page, "zh-CN");
          await expect(hint).toHaveText("Enter 发送 · Shift / Ctrl / ⌘ + Enter 换行");
          await expect(page.getByRole("button", { name: "发送", exact: true })).toHaveAttribute("title", "发送（Enter）");
          for (const key of ["Control", "Shift", "Meta", "Alt"]) {
            await input.fill("甲乙");
            await input.press("ArrowLeft");
            await input.press(key + "+Enter");
            await expect(input).toHaveValue("甲\n乙");
          }
          expect(sent).toHaveLength(0);
          await input.press("Enter");
          await expect(input).toHaveValue("");
          await expect(page.locator(".messages .user-message")).toHaveCount(1);
          expect(sent.splice(0)).toEqual(["甲\n乙"]);
          continue;
        }
        await expect(input).toHaveAttribute("enterkeyhint", "enter");
        await changeServerLanguage(page, "en");
        await expect(hint).toHaveText("Enter for a new line · Tap ↑ to send");
        await expect(page.getByRole("button", { name: "Send", exact: true })).toHaveAttribute("title", "Send");
        await changeServerLanguage(page, "zh-CN");
        await expect(hint).toHaveText("回车换行，轻点 ↑ 发送");
        const send = page.getByRole("button", { name: "发送", exact: true });
        await input.press("Enter");
        await expect(input).toHaveValue("\n");
        await expect(send).toBeDisabled();
        if (route === "workbench") {
          await page.locator(".composer input[type=file]").setInputFiles({
            name: "sample.png", mimeType: "image/png",
            buffer: await page.locator(".composer").screenshot(),
          });
          await expect(page.getByText("已附加 1 张图片")).toBeVisible();
        } else {
          await input.fill("/new");
          await expect(page.getByRole("option", { name: /new/ })).toBeVisible();
          await input.press("Enter");
          await expect(input).toHaveValue("/new\n");
          await expect(page.getByText("作为普通文本发送")).toBeVisible();
          await input.fill("@");
          await expect(page.getByRole("option", { name: /src/ })).toBeVisible();
          await input.press("Enter");
          await expect(input).toHaveValue("@src ");
          // 部分软键盘只提供可取消的换行编辑事件。
          await input.fill("@");
          await expect(page.getByRole("option", { name: /src/ })).toBeVisible();
          expect(await input.evaluate(node => node.dispatchEvent(new InputEvent("beforeinput", {
            inputType: "insertLineBreak", cancelable: true, bubbles: true,
          })))).toBe(false);
          await expect(input).toHaveValue("@src ");
        }
        await input.fill("甲中乙");
        await input.dispatchEvent("keydown", { key: "Enter", isComposing: true });
        await expect(input).toHaveValue("甲中乙");
        await input.evaluate((node: HTMLTextAreaElement) => node.setSelectionRange(1, 2));
        await input.press("Enter");
        await expect(input).toHaveValue("甲\n乙");
        await input.fill("甲乙");
        await input.press("ArrowLeft");
        await input.press("Enter");
        await page.setViewportSize({ width: 844, height: 390 });
        await input.press("Enter");
        await expect(input).toHaveValue("甲\n\n乙");
        await expect(input).toBeFocused();
        await page.keyboard.insertText("丙");
        await expect(input).toHaveValue("甲\n\n丙乙");
        await expect(send).toBeInViewport({ ratio: 1 });
        // 模拟横屏键盘缩小可视视口，布局视口宽高保持不变。
        await page.evaluate(() => {
          Object.defineProperty(visualViewport, "height", { configurable: true, value: 190 });
          visualViewport!.dispatchEvent(new Event("resize"));
        });
        await expect(input).toBeInViewport({ ratio: 1 });
        expect(await send.evaluate(node => node.getBoundingClientRect().bottom)).toBeLessThanOrEqual(190);
        await expect(send).toBeInViewport({ ratio: 1 });
        await page.evaluate(() => Reflect.deleteProperty(visualViewport!, "height"));
        await page.setViewportSize({ width: 390, height: 844 });
        if (route === "workbench") {
          expect(store.list("workbench")).toHaveLength(0);
          await expect(page.getByText("已附加 1 张图片")).toBeVisible();
        }
        expect(executions).toHaveLength(0);
        expect(sent).toHaveLength(0);
        await send.tap();
        await expect(input).toHaveValue("");
        await expect(page.locator(".messages .user-message")).toHaveCount(1);
        expect(sent.splice(0)).toEqual(["甲\n\n丙乙"]);
      }
      const text = isMobile ? "甲\n\n丙乙" : "甲\n乙";
      expect(store.list("workbench")[0].transcript).toEqual([{ role: "user", text }]);
      expect(executions).toEqual([text]);
    } finally {
      await page.close();
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}
