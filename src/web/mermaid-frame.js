/** 只在无同源权限的沙箱中运行，正文通过消息端口传入，不拼接进 HTML。 */
mermaid.initialize({
  startOnLoad: false,
  securityLevel: "strict",
  theme: "neutral",
  htmlLabels: false,
  suppressErrorRendering: true,
  flowchart: { htmlLabels: false, useMaxWidth: false },
  sequence: { useMaxWidth: false },
  // 甘特图按容器宽度排列日期，使用库的常规画布宽度以便在窄屏横向阅读。
  gantt: { useWidth: 1200 },
});

addEventListener("message", async (event) => {
  const port = event.ports[0];
  if (event.source !== parent || !port) return;
  const { source, id } = event.data;
  try {
    // 由随包渲染器识别图型，同一套隔离规则适用于所有图块。
    const { svg } = await mermaid.render(id, source);
    // 模板中的 SVG 保持惰性，序列化时补全命名空间，并去除图中链接。
    const template = document.createElement("template");
    template.innerHTML = svg;
    const root = template.content.querySelector("svg");
    for (const link of root.querySelectorAll("a")) {
      link.removeAttribute("href");
      link.removeAttributeNS("http://www.w3.org/1999/xlink", "href");
      link.removeAttribute("target");
    }
    // info 等无 viewBox 的 SVG 使用浏览器默认的固有视口。
    const box = root.viewBox.baseVal;
    const width = root.hasAttribute("viewBox") ? box.width : 300;
    const height = root.hasAttribute("viewBox") ? box.height : 150;
    if (!(width > 0 && height > 0)) throw new Error();
    port.postMessage({
      svg: new XMLSerializer().serializeToString(root),
      width,
      height,
    });
  } catch {
    port.postMessage(null);
  } finally {
    port.close();
  }
});
