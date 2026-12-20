/**
 * 轻量、安全的 Markdown 解析器（无 HTML 直出）：
 * 解析成 AST 后由 React 渲染为文本节点 / 元素，天然转义 HTML，防 XSS。
 *
 * 支持：段落、标题（# ~ ######）、有序 / 无序列表、围栏代码块（带语言标签，容忍流式
 * 未闭合）、引用块、分隔线；行内代码、加粗、斜体（* 与 _）、http(s) 链接、换行。
 */

export type InlineNode =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "code"; readonly text: string }
  | { readonly type: "strong"; readonly children: readonly InlineNode[] }
  | { readonly type: "em"; readonly children: readonly InlineNode[] }
  | { readonly type: "link"; readonly href: string; readonly children: readonly InlineNode[] }
  | { readonly type: "br" };

export type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;

export type MarkdownBlock =
  | { readonly type: "paragraph"; readonly text: string }
  | { readonly type: "heading"; readonly level: HeadingLevel; readonly text: string }
  | {
      readonly type: "code";
      readonly lang: string | null;
      readonly code: string;
      readonly closed: boolean;
    }
  | {
      readonly type: "list";
      readonly ordered: boolean;
      readonly start: number;
      readonly items: readonly string[];
    }
  | { readonly type: "blockquote"; readonly text: string }
  | { readonly type: "hr" };

const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})[ \t]*([^`]*)$/;
const FENCE_CLOSE_RE = /^\s{0,3}(`{3,}|~{3,})[ \t]*$/;
const HEADING_RE = /^\s{0,3}(#{1,6})[ \t]+(.*)$/;
const HR_RE = /^\s{0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const UL_RE = /^\s{0,3}[-*+][ \t]+(.*)$/;
const OL_RE = /^\s{0,3}(\d{1,9})[.)][ \t]+(.*)$/;
const QUOTE_RE = /^\s{0,3}>[ \t]?(.*)$/;

function isBlockStart(line: string): boolean {
  return (
    FENCE_OPEN_RE.test(line) ||
    HEADING_RE.test(line) ||
    HR_RE.test(line) ||
    UL_RE.test(line) ||
    OL_RE.test(line) ||
    QUOTE_RE.test(line)
  );
}

/** 只允许 http / https 链接，其它协议（javascript:、data: 等）一律不作为链接。 */
export function sanitizeHref(raw: string): string | null {
  const url = raw.trim();
  if (!/^https?:\/\/[^\s]+$/i.test(url)) return null;
  return url;
}

interface LinkMatch {
  readonly label: string;
  readonly href: string;
  readonly end: number;
}

function matchLink(src: string, start: number): LinkMatch | null {
  // src.charAt(start) === "["
  let i = start + 1;
  let labelEnd = -1;
  while (i < src.length) {
    const ch = src.charAt(i);
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "[" || ch === "\n") return null;
    if (ch === "]") {
      labelEnd = i;
      break;
    }
    i += 1;
  }
  if (labelEnd < 0) return null;
  if (src.charAt(labelEnd + 1) !== "(") return null;
  let j = labelEnd + 2;
  let parenEnd = -1;
  while (j < src.length) {
    const ch = src.charAt(j);
    if (ch === "\n" || ch === " " || ch === "\t") return null;
    if (ch === ")") {
      parenEnd = j;
      break;
    }
    j += 1;
  }
  if (parenEnd < 0) return null;
  const label = src.slice(start + 1, labelEnd);
  const href = sanitizeHref(src.slice(labelEnd + 2, parenEnd));
  if (href === null) return null;
  return { label, href, end: parenEnd + 1 };
}

function isWordChar(ch: string): boolean {
  return /[A-Za-z0-9]/.test(ch);
}

/** 查找行内斜体的闭合标记（跳过双写标记、空白前的不算闭合、下划线不粘连单词）。 */
function findEmClose(src: string, from: number, marker: string): number {
  let idx = from;
  while (idx < src.length) {
    const found = src.indexOf(marker, idx);
    if (found < 0) return -1;
    if (found <= from) {
      idx = found + 1;
      continue;
    }
    const before = src.charAt(found - 1);
    const after = src.charAt(found + marker.length);
    const touchesDouble = before === marker || after === marker;
    const boundaryOk = marker !== "_" || !isWordChar(after);
    if (!touchesDouble && boundaryOk && before !== "\n" && !/\s/.test(before)) {
      return found;
    }
    idx = found + 1;
  }
  return -1;
}

function parseInlineInternal(src: string, depth: number): InlineNode[] {
  const nodes: InlineNode[] = [];
  let buffer = "";
  const flush = (): void => {
    if (buffer.length > 0) {
      nodes.push({ type: "text", text: buffer });
      buffer = "";
    }
  };

  let i = 0;
  while (i < src.length) {
    const ch = src.charAt(i);

    if (ch === "\n") {
      flush();
      nodes.push({ type: "br" });
      i += 1;
      continue;
    }

    // 行内代码 `code`
    if (ch === "`") {
      const end = src.indexOf("`", i + 1);
      if (end > i + 1) {
        flush();
        nodes.push({ type: "code", text: src.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
      buffer += ch;
      i += 1;
      continue;
    }

    // 加粗 **text**（只认星号；下划线只用于单字符斜体，避免误伤 __init__ 之类的标识符）
    if (ch === "*" && src.charAt(i + 1) === "*" && depth < 6) {
      let end = src.indexOf("**", i + 2);
      // 跳过不合理的闭合（空内容 / 含空行）
      while (end >= 0) {
        const inner = src.slice(i + 2, end);
        if (inner.length > 0 && !/\n\s*\n/.test(inner)) break;
        end = src.indexOf("**", end + 2);
      }
      if (end > i + 2) {
        flush();
        nodes.push({
          type: "strong",
          children: parseInlineInternal(src.slice(i + 2, end), depth + 1),
        });
        i = end + 2;
        continue;
      }
      buffer += "**";
      i += 2;
      continue;
    }

    // 斜体 *text* / _text_
    if (ch === "*" || ch === "_") {
      const prev = i > 0 ? src.charAt(i - 1) : "";
      const markerOk = ch === "*" || !isWordChar(prev);
      if (markerOk && depth < 6) {
        const end = findEmClose(src, i + 1, ch);
        if (end > i + 1) {
          const inner = src.slice(i + 1, end);
          if (inner.length > 0 && !/\n/.test(inner) && !/^\s|\s$/.test(inner)) {
            flush();
            nodes.push({ type: "em", children: parseInlineInternal(inner, depth + 1) });
            i = end + 1;
            continue;
          }
        }
      }
      buffer += ch;
      i += 1;
      continue;
    }

    // 链接 [label](https://...)
    if (ch === "[") {
      const link = matchLink(src, i);
      if (link !== null) {
        flush();
        nodes.push({
          type: "link",
          href: link.href,
          children: parseInlineInternal(link.label, depth + 1),
        });
        i = link.end;
        continue;
      }
      buffer += ch;
      i += 1;
      continue;
    }

    buffer += ch;
    i += 1;
  }
  flush();
  return mergeAdjacentText(nodes);
}

/** 合并相邻文本节点，让 AST / 渲染结果更干净。 */
function mergeAdjacentText(nodes: readonly InlineNode[]): InlineNode[] {
  const merged: InlineNode[] = [];
  for (const node of nodes) {
    const last = merged[merged.length - 1];
    if (node.type === "text" && last !== undefined && last.type === "text") {
      merged[merged.length - 1] = { type: "text", text: last.text + node.text };
    } else {
      merged.push(node);
    }
  }
  return merged;
}

/** 行内解析：返回 InlineNode 列表（嵌套深度受限，不会无限递归）。 */
export function parseInline(source: string): InlineNode[] {
  return parseInlineInternal(source, 0);
}

/** 块级解析：输入 Markdown 文本，输出块列表；对未闭合的代码围栏宽容（流式输出）。 */
export function parseMarkdown(source: string): MarkdownBlock[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (line.trim() === "") {
      i += 1;
      continue;
    }

    // 围栏代码块
    const fence = FENCE_OPEN_RE.exec(line);
    if (fence !== null) {
      const marker = fence[1] ?? "```";
      const fenceChar = marker.charAt(0);
      const fenceLen = marker.length;
      const info = (fence[2] ?? "").trim();
      const lang = info.length > 0 ? (info.split(/\s+/)[0] ?? null) : null;
      const codeLines: string[] = [];
      let closed = false;
      i += 1;
      while (i < lines.length) {
        const current = lines[i] ?? "";
        const closeMatch = FENCE_CLOSE_RE.exec(current);
        if (closeMatch !== null) {
          const closeMarker = closeMatch[1] ?? "";
          if (closeMarker.charAt(0) === fenceChar && closeMarker.length >= fenceLen) {
            closed = true;
            i += 1;
            break;
          }
        }
        codeLines.push(current);
        i += 1;
      }
      blocks.push({ type: "code", lang, code: codeLines.join("\n"), closed });
      continue;
    }

    // 标题
    const heading = HEADING_RE.exec(line);
    if (heading !== null) {
      const rawLevel = (heading[1] ?? "#").length;
      const level = Math.min(6, Math.max(1, rawLevel)) as HeadingLevel;
      const text = (heading[2] ?? "").replace(/[ \t]+#+[ \t]*$/, "").trim();
      blocks.push({ type: "heading", level, text });
      i += 1;
      continue;
    }

    // 分隔线（要在列表之前判断，避免 "- - -" 被当作列表）
    if (HR_RE.test(line)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    // 列表（有序 / 无序）
    const ul = UL_RE.exec(line);
    const ol = OL_RE.exec(line);
    if (ul !== null || ol !== null) {
      const ordered = ol !== null;
      const parsedStart = ordered ? Number.parseInt(ol?.[1] ?? "1", 10) : 1;
      const start = Number.isFinite(parsedStart) && parsedStart >= 1 ? parsedStart : 1;
      const items: string[] = [];
      while (i < lines.length) {
        const current = lines[i] ?? "";
        const match = ordered ? OL_RE.exec(current) : UL_RE.exec(current);
        if (match !== null) {
          items.push((ordered ? match[2] : match[1]) ?? "");
          i += 1;
          continue;
        }
        // 缩进的续行并入上一项
        if (items.length > 0 && /^[ \t]+\S/.test(current) && !HR_RE.test(current)) {
          const lastIndex = items.length - 1;
          items[lastIndex] = `${items[lastIndex] ?? ""}\n${current.trim()}`;
          i += 1;
          continue;
        }
        break;
      }
      blocks.push({ type: "list", ordered, start, items });
      continue;
    }

    // 引用块
    const quote = QUOTE_RE.exec(line);
    if (quote !== null) {
      const parts: string[] = [];
      while (i < lines.length) {
        const match = QUOTE_RE.exec(lines[i] ?? "");
        if (match === null) break;
        parts.push(match[1] ?? "");
        i += 1;
      }
      blocks.push({ type: "blockquote", text: parts.join("\n") });
      continue;
    }

    // 段落：直到空行或下一个块级起始
    const paragraph: string[] = [line.trim()];
    i += 1;
    while (i < lines.length) {
      const current = lines[i] ?? "";
      if (current.trim() === "") break;
      if (isBlockStart(current)) break;
      paragraph.push(current.trim());
      i += 1;
    }
    blocks.push({ type: "paragraph", text: paragraph.join("\n") });
  }

  return blocks;
}
