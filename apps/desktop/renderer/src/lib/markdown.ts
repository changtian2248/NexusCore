/**
 * 轻量、安全的 Markdown 解析器（无 HTML 直出）：
 * 解析成 AST 后由 React 渲染为文本节点 / 元素，天然转义 HTML，防 XSS。
 *
 * 支持：段落、标题（# ~ ######）、GFM 表格（对齐、转义竖线、行内代码里的竖线）、
 * 嵌套有序 / 无序列表（含任务清单）、围栏代码块（容忍流式未闭合）、引用块、分隔线；
 * 行内代码、加粗、斜体、删除线、http(s) 链接、图片占位（默认不联网）、换行。
 * 安全性质不变：AST → React 文本节点，全仓无 dangerouslySetInnerHTML，链接和图片
 * 只放行 http(s)；图片默认不自动加载，用户点了才联网（D4）。
 */

export type InlineNode =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "code"; readonly text: string }
  | { readonly type: "strong"; readonly children: readonly InlineNode[] }
  | { readonly type: "em"; readonly children: readonly InlineNode[] }
  | { readonly type: "link"; readonly href: string; readonly children: readonly InlineNode[] }
  | { readonly type: "strike"; readonly children: readonly InlineNode[] }
  /** 图片：src 只可能是 http(s)。渲染默认出占位，不自动联网。 */
  | { readonly type: "image"; readonly alt: string; readonly src: string }
  | { readonly type: "br" };

export interface ListItem {
  readonly text: string;
  /** 任务清单：true 已完成 / false 未完成 / null 不是任务项。 */
  readonly checked: boolean | null;
  readonly sublist: MarkdownList | null;
}
export interface MarkdownList {
  readonly ordered: boolean;
  readonly start: number;
  readonly items: readonly ListItem[];
}
export type TableAlign = "left" | "center" | "right" | null;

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
  | ({ readonly type: "list" } & MarkdownList)
  | {
      readonly type: "table";
      readonly header: readonly string[];
      readonly align: readonly TableAlign[];
      readonly rows: readonly (readonly string[])[];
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

    // 图片 ![alt](https://...)：只认 http(s)，渲染层默认不加载。
    if (ch === "!" && src.charAt(i + 1) === "[") {
      const link = matchLink(src, i + 1);
      if (link !== null) {
        flush();
        nodes.push({ type: "image", alt: link.label, src: link.href });
        i = link.end;
        continue;
      }
      buffer += ch;
      i += 1;
      continue;
    }

    // 删除线 ~~text~~
    if (ch === "~" && src.charAt(i + 1) === "~" && depth < 6) {
      const end = src.indexOf("~~", i + 2);
      if (end > i + 2 && !/\n/.test(src.slice(i + 2, end))) {
        flush();
        nodes.push({ type: "strike", children: parseInlineInternal(src.slice(i + 2, end), depth + 1) });
        i = end + 2;
        continue;
      }
      buffer += "~~";
      i += 2;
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


/* ------------------------------------------------------------------ 表格 */

/** 切一行表格：认 \| 转义，行内代码里的竖线不切。头尾的竖线可选。 */
export function splitTableRow(line: string): string[] {
  let src = line.trim();
  if (src.startsWith("|")) src = src.slice(1);
  if (src.endsWith("|") && !src.endsWith("\\|")) src = src.slice(0, -1);
  const cells: string[] = [];
  let current = "";
  let inCode = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src.charAt(i);
    if (ch === "\\" && src.charAt(i + 1) === "|") { current += "|"; i += 1; continue; }
    if (ch === "`") { inCode = !inCode; current += ch; continue; }
    if (ch === "|" && !inCode) { cells.push(current.trim()); current = ""; continue; }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

/** 分隔行 → 对齐数组；不是分隔行给 null。至少一格，且每格都是 --- 形态。 */
export function parseTableDelimiter(line: string): TableAlign[] | null {
  if (!line.includes("-")) return null;
  const cells = splitTableRow(line);
  if (cells.length === 0 || cells.some((c) => !/^:?-{1,}:?$/.test(c))) return null;
  return cells.map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : c.startsWith(":") ? "left" : null));
}

function looksLikeTable(lines: readonly string[], i: number): boolean {
  const head = lines[i] ?? "";
  const next = lines[i + 1];
  if (next === undefined || !head.includes("|")) return false;
  const align = parseTableDelimiter(next);
  // 表头格数要和分隔行对上，不然普通段落带竖线加一条 --- 就被误吞成表格。
  return align !== null && splitTableRow(head).length === align.length;
}

/* ------------------------------------------------------------------ 列表 */

interface RawListLine { indent: number; ordered: boolean; start: number; text: string }

function matchListLine(line: string): RawListLine | null {
  const m = /^([ \t]*)(?:([-+*])|(\d{1,9})[.)])[ \t]+(.*)$/.exec(line);
  if (m === null) return null;
  // 制表符按 2 列算，和两空格缩进的常见写法对齐。
  const indent = (m[1] ?? "").replace(/\t/g, "  ").length;
  const ordered = m[3] !== undefined;
  const start = ordered ? Number.parseInt(m[3] ?? "1", 10) : 1;
  return { indent, ordered, start: Number.isFinite(start) && start >= 1 ? start : 1, text: m[4] ?? "" };
}

/**
 * 按缩进把一串列表行折成嵌套结构。缩进比上一项深 = 上一项的子列表；
 * 深浅对不齐（模型写得随意）时就近归层，不丢项、不死循环。深度封顶 6。
 */
function buildList(rows: readonly RawListLine[], from: number, indent: number, depth: number): { list: MarkdownList; next: number } {
  const first = rows[from]!;
  const items: ListItem[] = [];
  let i = from;
  while (i < rows.length) {
    const row = rows[i]!;
    if (row.indent < indent) break;
    if (row.indent > indent) {
      // 理论上子列表在下面就地消费了；走到这说明开头就缩进，按本层收。
      if (items.length === 0) { /* fallthrough */ } else break;
    }
    if (items.length > 0 && row.ordered !== first.ordered && row.indent === indent) break;
    const task = /^\[([ xX])\][ \t]+(.*)$/.exec(row.text);
    let item: ListItem = {
      text: task ? (task[2] ?? "") : row.text,
      checked: task ? (task[1] ?? " ").toLowerCase() === "x" : null,
      sublist: null,
    };
    i += 1;
    // 紧跟的更深缩进 = 这一项的子列表（同层可能混有序无序，只收第一组，剩下的归外层循环再收）。
    while (i < rows.length && rows[i]!.indent > indent && depth < 6) {
      const sub = buildList(rows, i, rows[i]!.indent, depth + 1);
      item = item.sublist === null
        ? { ...item, sublist: sub.list }
        : { ...item, sublist: { ...item.sublist, items: [...item.sublist.items, ...sub.list.items] } };
      i = sub.next;
    }
    // 深度到顶还剩的深缩进行并进文本，别丢。
    while (i < rows.length && rows[i]!.indent > indent) {
      item = { ...item, text: `${item.text}\n${rows[i]!.text}` };
      i += 1;
    }
    items.push(item);
  }
  return { list: { ordered: first.ordered, start: first.start, items }, next: i };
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

    // 表格（表头 + 分隔行；流式输出里分隔行没到之前先按段落走，到了就成表）
    if (looksLikeTable(lines, i)) {
      const header = splitTableRow(line);
      const align = parseTableDelimiter(lines[i + 1] ?? "") ?? [];
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length) {
        const current = lines[i] ?? "";
        if (current.trim() === "" || !current.includes("|") || FENCE_OPEN_RE.test(current)) break;
        const cells = splitTableRow(current);
        // 格数对不齐：少的补空、多的截断（GFM 规矩），不让整张表散架。
        rows.push(header.map((_, c) => cells[c] ?? ""));
        i += 1;
      }
      blocks.push({ type: "table", header, align, rows });
      continue;
    }

    // 列表（嵌套有序 / 无序 / 任务清单；缩进续行并入上一项）
    if (UL_RE.test(line) || OL_RE.test(line)) {
      const rows: RawListLine[] = [];
      while (i < lines.length) {
        const current = lines[i] ?? "";
        if (current.trim() === "") {
          // 空行后还是列表行就继续（松散列表），不是就收。
          const ahead = lines[i + 1] ?? "";
          if (rows.length > 0 && matchListLine(ahead) !== null && !HR_RE.test(ahead)) { i += 1; continue; }
          break;
        }
        if (HR_RE.test(current)) break;
        const row = matchListLine(current);
        if (row !== null) { rows.push(row); i += 1; continue; }
        if (rows.length > 0 && /^[ \t]+\S/.test(current)) {
          const last = rows[rows.length - 1]!;
          rows[rows.length - 1] = { ...last, text: `${last.text}\n${current.trim()}` };
          i += 1;
          continue;
        }
        break;
      }
      let at = 0;
      while (at < rows.length) {
        const built = buildList(rows, at, rows[at]!.indent, 0);
        blocks.push({ type: "list", ...built.list });
        at = built.next > at ? built.next : at + 1;
      }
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
      if (looksLikeTable(lines, i)) break;
      paragraph.push(current.trim());
      i += 1;
    }
    blocks.push({ type: "paragraph", text: paragraph.join("\n") });
  }

  return blocks;
}
