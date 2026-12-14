import { expect, type Locator, type Page } from "@playwright/test";

/** 选中行的主题色应覆盖标题和三点按钮，悬停在任一处都不能被默认色替换。 */
export async function checkSelectedSession(row: Locator) {
  await expect(row.locator(".session.active")).toBeVisible();
  const title = row.locator("strong");
  const menu = row.locator(".ui-menu .ui-icon");
  await expect(row.locator(".session")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  const color = await row.evaluate(node => getComputedStyle(node).color);
  const background = await row.evaluate(node => getComputedStyle(node).backgroundColor);
  expect(background).not.toBe("rgba(0, 0, 0, 0)");
  for (const target of [title, menu]) {
    await target.hover();
    await expect(row).toHaveCSS("background-color", background);
    await expect(title).toHaveCSS("color", color);
    await expect(menu.locator("svg")).toHaveCSS("color", color);
  }
}

/** 以实际渲染色校验两类会话，避免全局主题正确但正文、输入区或移动抽屉仍使用旧色。 */
export async function checkDeepInkChat(page: Page) {
  const bubble = page.locator(".user-message > :is(.prose, .workbench-markdown)").first();
  const reply = page.locator(".message:not(.user-message) > .workbench-markdown").last();
  await expect(page.locator(".chat")).toHaveCSS("background-color", "rgb(17, 20, 22)");
  await expect(page.locator(".session-list")).toHaveCSS("background-color", "rgb(25, 29, 32)");
  await expect(page.locator(".chat .composer")).toHaveCSS("background-color", "rgb(32, 38, 41)");
  await expect(bubble).toHaveCSS("background-color", "rgb(28, 53, 50)");
  for (const text of [page.locator(".chat-heading h2"), bubble, reply]) {
    await expect(text).toHaveCSS("color", "rgb(230, 232, 234)");
  }
}

/** 验证真实移动抽屉的可用宽度、背景保留、焦点循环及关闭恢复。 */
export async function checkSessionDrawer(page: Page, trigger: string) {
  const sidebar = page.locator(".session-list");
  const original = await page.locator("html").getAttribute("data-theme");
  for (const [theme, canvas, rail] of [
    ["light", "#f3f2ee", "#ecebe6"],
    ["dark", "#151517", "#18191b"],
    ["bug", "#e9dfd1", "#34281f"],
  ]) {
    await page.evaluate(
      (theme) => (document.documentElement.dataset.theme = theme),
      theme,
    );
    expect(
      await page
        .locator("html")
        .evaluate((node) =>
          getComputedStyle(node).getPropertyValue("--canvas").trim(),
        ),
    ).toBe(canvas);
    expect(
      await page
        .locator("html")
        .evaluate((node) =>
          getComputedStyle(node).getPropertyValue("--rail").trim(),
        ),
    ).toBe(rail);
    await page.screenshot({
      path: `.vibe/brand-${trigger}-${theme}.png`,
      animations: "disabled",
    });
  }
  await page.evaluate((theme) => {
    document.documentElement.dataset.theme = theme || "light";
  }, original);
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(sidebar).toBeVisible();
    // 检查整行而非仅标题按钮，避免菜单外边距把列表悄悄撑高。
    const rows = await sidebar.locator(".session-entry").evaluateAll((nodes) =>
      nodes.map((node) => {
        const row = node.getBoundingClientRect();
        const menu = node
          .querySelector(".ui-menu button")!
          .getBoundingClientRect();
        return {
          height: row.height,
          menuHeight: menu.height,
          offset: Math.abs(menu.top - row.top),
        };
      }),
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.height).toBe(44);
      expect(row.menuHeight).toBe(44);
      expect(row.offset).toBeLessThanOrEqual(1);
    }
    await expect.poll(async () => (await sidebar.boundingBox())!.x).toBe(0);
    const box = (await sidebar.boundingBox())!;
    expect(box.width).toBeLessThan(width - 30);
    expect(box.width).toBeLessThanOrEqual(310);
    await expect(page.locator(".chat")).toBeVisible();
    expect(
      await page
        .locator(".chat")
        .evaluate((node) => (node as HTMLElement).inert),
    ).toBe(true);
    await page
      .getByRole("button", { name: "关闭会话列表", exact: true })
      .focus();
    await page.keyboard.press("Shift+Tab");
    expect(
      await sidebar.evaluate((node) => node.contains(document.activeElement)),
    ).toBe(true);
    await page.keyboard.press("Tab");
    await expect(
      page.getByRole("button", { name: "关闭会话列表", exact: true }),
    ).toBeFocused();
    await page.screenshot({
      path: `.vibe/brand-${trigger}-${width}.png`,
      animations: "disabled",
    });
    await page.keyboard.press("Escape");
    await expect(sidebar).toBeHidden();
    await expect(
      page.getByRole("button", { name: trigger, exact: true }),
    ).toBeFocused();
    await page.getByRole("button", { name: trigger, exact: true }).click();
    await page
      .locator(".session-scrim")
      .click({ position: { x: width - 8, y: 300 } });
    await expect(sidebar).toBeHidden();
    await page.getByRole("button", { name: trigger, exact: true }).click();
  }
}

/** 用超长中英文覆盖实际标题布局，检查单行省略和视口边界后恢复原文。 */
export async function checkLongChatTitle(page: Page) {
  const heading = page.locator(".chat-heading h2");
  const original = await heading.textContent();
  const header = page.locator(".ui-conversation-header");
  await expect(header).toHaveCount(1);
  const summary = header.locator(".ui-conversation-copy small");
  const originalSummary = await summary.textContent();
  await expect(heading).toHaveAttribute("title", original!);
  for (const width of [320, 390, 844, 1440]) {
    await page.setViewportSize({ width, height: width === 844 ? 390 : 900 });
    expect((await header.boundingBox())!.height).toBeLessThanOrEqual(72);
    await summary.evaluate((node) => {
      node.textContent =
        "App Server Home / " + "LongProjectDirectory".repeat(20);
    });
    await expect(summary).toHaveCSS("white-space", "nowrap");
    const copy = (await header.locator(".ui-conversation-copy").boundingBox())!;
    const actions = (await header
      .locator(".ui-conversation-actions")
      .boundingBox())!;
    expect(copy.x + copy.width).toBeLessThanOrEqual(actions.x);
    expect(actions.x + actions.width).toBeLessThanOrEqual(width);
    for (const title of [
      "这是一个需要保持单行的很长会话标题".repeat(12),
      "VeryLongSessionTitle".repeat(20),
    ]) {
      await heading.evaluate((node, text) => {
        node.textContent = text;
      }, title);
      await expect(heading).toHaveCSS("white-space", "nowrap");
      await expect(heading).toHaveCSS("text-overflow", "ellipsis");
      const size = await heading.evaluate((node) => ({
        width: node.clientWidth,
        scroll: node.scrollWidth,
        height: node.getBoundingClientRect().height,
        line: parseFloat(getComputedStyle(node).lineHeight),
      }));
      expect(size.width).toBeGreaterThan(20);
      expect(size.scroll).toBeGreaterThan(size.width);
      expect(size.height).toBeLessThanOrEqual(size.line + 1);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
    }
  }
  await heading.evaluate((node, text) => {
    node.textContent = text;
  }, original);
  await summary.evaluate((node, text) => {
    node.textContent = text;
  }, originalSummary);
  await page.setViewportSize({ width: 390, height: 844 });
  await header.screenshot({
    path: `.vibe/audit/unified-header-${(await page.locator(".workbench-layout").count()) ? "workbench" : "environment"}.png`,
    animations: "disabled",
  });
  await page.setViewportSize({ width: 1440, height: 900 });
}
