import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createApp } from "../src/server/app.js";
import { digest } from "../src/server/security.js";
import {
  attachmentExamples,
  classDiagram,
  flow,
  sequence,
} from "./attachment-markdown-fixture.js";
import { diagramSamples } from "./mermaid-diagram-samples.js";

test.use({ hasTouch: true, reducedMotion: "reduce" });

/** 隔离历史与增量通过真实页面的 HTTP 和 SSE 入口，文件预览和会话共用图型样例。 */
test("会话 Mermaid 与文件预览的图型、复制和流式围栏一致", async ({
  page,
  context,
}) => {
  const dir = await mkdtemp(join(tmpdir(), "chat-mermaid-"));
  const options = {
    dataDir: dir,
    publicUrl: "http://127.0.0.1",
    webDir: resolve("dist/web"),
    secureCookie: false,
  };
  const { app, store, service } = await createApp(options);
  const examples = [flow, sequence, classDiagram, ...diagramSamples];
  const markdown =
    attachmentExamples +
    "\n\n" +
    diagramSamples
      .map((source) => "~~~MeRmAiD\n" + source + "\n~~~")
      .join("\n\n");
  const transcript = [{ role: "assistant", text: markdown }];
  const bench = store.put("workbench", {
    title: "Mermaid",
    permission: "ask",
    status: "idle",
    history: [],
    transcript,
  });
  const env = store.put("environments", { name: "Mermaid", approved: true });
  const project = service.save("projects", {
    name: "Mermaid",
    directories: [{ environmentId: env.id, rootId: "root", relativePath: "." }],
  });
  const agent = service.save("agents", { name: "Mermaid" });
  const sessionOptions = {
    projectId: project.id,
    environmentId: env.id,
    rootId: "root",
    agentId: agent.id,
  };
  const userText = "~~~mermaid\n" + sequence + "\n~~~";
  const run = randomUUID();
  let events: any[] = [];
  let status = "running";
  service.peers.set(env.id, {
    call: async (method: string) =>
      method === "session.history"
        ? { events, interactions: [], executionId: run, status }
        : { status: "running" },
    close() {},
  } as any);
  const codex = service.createSession({
    ...sessionOptions,
    title: "Codex",
    runtime: "codex",
  });
  const claude = service.createSession({
    ...sessionOptions,
    title: "Claude",
    runtime: "claude",
  });
  const token = randomUUID();
  store.put("users", { username: "fixture" }, "owner");
  store.db
    .prepare("INSERT INTO auth_sessions VALUES(?,?,?)")
    .run(digest(token), "owner", Date.now() + 600000);
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  options.publicUrl = base;
  await context.addCookies([
    { name: "relay_session", value: token, url: base },
  ]);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const foreign: string[] = [];
  page.on("request", (r) => {
    if (/^https?:/.test(r.url()) && new URL(r.url()).origin !== base)
      foreign.push(r.url());
  });
  const messages = page.locator(".messages");
  const image = (source: string) =>
    messages.getByRole("img", { name: source, exact: true });
  const images = messages.locator(".attachment-diagram img");
  const warning = messages.locator(".file-warning");
  const prefix = "~~~~MERMAID\n" + classDiagram;
  try {
    for (const [id, route] of [
      [bench.id, "workbench"],
      [codex.id, "chat"],
    ]) {
      events = [
        {
          type: "item/completed",
          data: {
            item: { id: "history", type: "agentMessage", text: markdown },
          },
        },
      ];
      await page.goto(base + "/#" + route + "/" + id);
      await expect(images).toHaveCount(examples.length, { timeout: 35000 });
      expect(
        await images.evaluateAll(async (nodes) =>
          Promise.all(
            nodes.map(async (node) => {
              const img = node as HTMLImageElement;
              await img.decode();
              return img.naturalWidth && img.naturalHeight ? img.alt : "";
            }),
          ),
        ),
      ).toEqual(examples.map((source) => source.trim()));
      await expect(warning).toHaveCount(2);
      const trigger = image(flow).locator("..");
      for (const width of [1440, 320, 390]) {
        const height = 850;
        await page.setViewportSize({ width, height });
        expect(
          await trigger.evaluate((el) => {
            const block = el.closest(".markdown-code-block")!;
            return (
              block.scrollWidth <= block.clientWidth &&
              el.scrollWidth <= el.clientWidth
            );
          }),
        ).toBe(true);
        if (width === 390) {
          await trigger.focus();
          await page.keyboard.press("Enter");
        } else {
          await trigger.tap();
        }
        const viewer = page.getByRole("dialog", { name: /Mermaid/ });
        await expect(viewer).toBeVisible();
        expect(await viewer.boundingBox()).toEqual({
          x: 0,
          y: 0,
          width,
          height,
        });
        const fullImage = viewer.getByRole("img", { name: flow, exact: true });
        await expect(fullImage).toHaveAttribute(
          "src",
          (await image(flow).getAttribute("src"))!,
        );
        if (width === 320) {
          const actualSize = await fullImage.boundingBox();
          expect(actualSize!.width).toBeGreaterThan(
            (await image(flow).boundingBox())!.width,
          );
          const surface = fullImage.locator("..");
          await surface.focus();
          await page.keyboard.press("ArrowRight");
          await expect
            .poll(() => surface.evaluate((el) => el.scrollLeft))
            .toBeGreaterThan(0);
        }
        if (width === 390) await page.keyboard.press("Escape");
        else await viewer.getByRole("button").tap();
        await expect(viewer).toHaveCount(0);
        await expect(trigger).toBeFocused();
        expect(page.url()).toContain(id);
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        ).toBe(true);
      }
      const block = trigger.locator(
        "xpath=ancestor::*[contains(@class,'markdown-code-block')][1]",
      );
      await block.locator(".markdown-code-toolbar button").tap();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
        flow + "\n",
      );
      await messages.locator(".message-copy button").first().click();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
        markdown,
      );
      await page.setViewportSize({ width: 1440, height: 900 });
    }

    // 逐步补齐四字符围栏，已结束的图块可在同一轮内先于下一张图显示。
    await page.goto(base + "/#workbench/" + bench.id);
    const history = Array.from({ length: 30 }, (_, index) => ({
      role: "user",
      text: "历史 " + index,
    }));
    store.put(
      "workbench",
      { transcript: history, status: "running", partial: "~~" },
      bench.id,
    );
    const partial = messages.locator(".message").last();
    await expect(partial).toContainText("~~");
    store.put("workbench", { partial: prefix + "\n~~" }, bench.id);
    await expect(partial.locator("pre")).toContainText("读取审批模式");
    await expect(
      partial.locator(".file-warning, .attachment-diagram img"),
    ).toHaveCount(0);
    await messages.focus();
    await messages.press("Home");
    await expect.poll(() => messages.evaluate((el) => el.scrollTop)).toBe(0);
    store.put(
      "workbench",
      { partial: prefix + "\n~~~~\n\n~~~mermaid\nbad" },
      bench.id,
    );
    await expect(image(classDiagram)).toBeVisible();
    await expect(warning).toHaveCount(0);
    expect(await messages.evaluate((el) => el.scrollTop)).toBe(0);
    store.put("workbench", { status: "interrupted" }, bench.id);
    await expect(warning).toHaveCount(1);
    await page.reload();
    await expect(image(classDiagram)).toBeVisible();

    for (const session of [codex, claude]) {
      events = [
        {
          type: "user",
          data: { text: userText },
          executionId: run,
          sequence: 1,
        },
      ];
      status = "running";
      store.put("sessions", { executionId: run, status }, session.id);
      await page.goto(base + "/#chat/" + session.id);
      await expect(image(sequence)).toBeVisible();
      const emit = (type: string, data: unknown) => {
        const event = {
          executionId: run,
          sequence: events.length + 1,
          type,
          data,
        };
        events.push(event);
        service.sessionEvents.emit(session.id, {
          type: "update",
          executionId: run,
          status,
          event,
        });
      };
      const stream = (event: unknown) => emit("stream_event", { event });
      if (session === claude) {
        stream({ type: "message_start", message: { id: "live" } });
        stream({
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        });
      }
      const delta = (text: string) =>
        session === codex
          ? emit("item/agentMessage/delta", { itemId: "live", delta: text })
          : stream({
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text },
            });
      delta(prefix + "\n~~");
      await expect(messages.locator("pre").last()).toContainText(
        "读取审批模式",
      );
      await expect(warning).toHaveCount(0);
      await expect(image(classDiagram)).toHaveCount(0);
      delta("~~\n\n~~~mermaid\nbad");
      await expect(image(classDiagram)).toBeVisible();
      await expect(warning).toHaveCount(0);
      status = "cancelled";
      store.put("sessions", { status }, session.id);
      service.sessionEvents.emit(session.id, {
        type: "execution-state",
        executionId: run,
        status,
      });
      await expect(warning).toHaveCount(1);
      await page.reload();
      await expect(image(classDiagram)).toBeVisible();
    }
    // 阶段启动创建的会话也从相同的历史与增量接口读取正文。
    const stage = randomUUID(),
      done = randomUUID();
    const board = service.save("boards", {
      name: "Mermaid",
      projectId: project.id,
      stages: [
        {
          id: randomUUID(),
          fixedRole: "start",
          name: "开始",
          type: "human",
          targets: [stage],
        },
        {
          id: stage,
          name: "执行",
          type: "agent",
          ...sessionOptions,
          targets: [done],
        },
        { id: done, name: "完成", type: "done", targets: [] },
      ],
    });
    const item = service.createItem({
      boardId: board.id,
      startStageId: stage,
      title: "Mermaid",
    });
    const execution = service.execution(
      store.get("items", item.id).executionId,
    );
    service.saveLanguage({ preference: "en" });
    events = [{ type: "user", data: { text: userText } }];
    await page.goto(base + "/#chat/" + execution.session_id);
    await page.reload();
    await expect(image(sequence)).toBeVisible();
    const update = {
      type: "item/completed",
      sequence: 1,
      executionId: execution.id,
      data: {
        item: {
          id: "stage",
          type: "agentMessage",
          text: prefix + "\n~~~~\n\n~~~mermaid\nbad",
        },
      },
    };
    events.push(update);
    service.sessionEvents.emit(execution.session_id, {
      type: "update",
      executionId: execution.id,
      event: update,
    });
    await expect(warning).toHaveText(
      "Cannot display this diagram. The Mermaid source is shown below.",
    );
    for (const theme of ["light", "dark", "bug"]) {
      await page.evaluate(
        (value) => (document.documentElement.dataset.theme = value),
        theme,
      );
      await expect(image(classDiagram)).toBeVisible();
      await image(classDiagram).screenshot({
        path: `.vibe/chat-themes/${theme}.png`,
      });
    }
    expect(foreign).toEqual([]);
  } finally {
    await context.close();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
