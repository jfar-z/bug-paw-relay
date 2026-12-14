import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { digest } from "../src/server/security.js";
import { createApp } from "../src/server/app.js";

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
    const sessionSearch = page.getByPlaceholder("搜索会话");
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
