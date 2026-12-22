/** 复制文本到剪贴板：优先 Clipboard API，失败时回退到隐藏 textarea。 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard !== undefined) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 降级到 execCommand */
  }
  try {
    if (typeof document === "undefined") return false;
    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "0";
    area.style.left = "0";
    area.style.opacity = "0";
    document.body.appendChild(area);
    try {
      area.focus();
      area.select();
      return document.execCommand("copy");
    } finally {
      area.remove();
      prevFocus?.focus();
    }
  } catch {
    return false;
  }
}
