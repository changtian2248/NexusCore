import { describe, expect, it } from "vitest";
import { parseInline, parseMarkdown, sanitizeHref, type InlineNode } from "./markdown.js";

function flattenInline(nodes: readonly InlineNode[]): string {
  return nodes
    .map((node) => {
      switch (node.type) {
        case "text":
        case "code":
          return node.text;
        case "strong":
        case "em":
        case "link":
          return flattenInline(node.children);
        case "br":
          return "\n";
        default:
          return "";
      }
    })
    .join("");
}

function collectTypes(nodes: readonly InlineNode[]): string[] {
  const types: string[] = [];
  for (const node of nodes) {
    types.push(node.type);
    if (node.type === "strong" || node.type === "em" || node.type === "link") {
      types.push(...collectTypes(node.children));
    }
  }
  return types;
}

function collectLinks(nodes: readonly InlineNode[]): string[] {
  const hrefs: string[] = [];
  for (const node of nodes) {
    if (node.type === "link") {
      hrefs.push(node.href);
      hrefs.push(...collectLinks(node.children));
    } else if (node.type === "strong" || node.type === "em") {
      hrefs.push(...collectLinks(node.children));
    }
  }
  return hrefs;
}

describe("markdown：块级解析", () => {
  it("标题、段落、无序/有序列表与分隔线", () => {
    const blocks = parseMarkdown(
      ["# 一级标题", "", "这是一个段落。", "第二行。", "", "- 第一项", "- 第二项", "", "3. 从三开始", "4. 第四项", "", "---"].join(
        "\n",
      ),
    );
    expect(blocks).toEqual([
      { type: "heading", level: 1, text: "一级标题" },
      { type: "paragraph", text: "这是一个段落。\n第二行。" },
      { type: "list", ordered: false, start: 1, items: ["第一项", "第二项"] },
      { type: "list", ordered: true, start: 3, items: ["从三开始", "第四项"] },
      { type: "hr" },
    ]);
  });

  it("围栏代码块：保留语言标签与内容；未闭合（流式输出中）标记 closed=false", () => {
    const closed = parseMarkdown(["说明：", "```ts", "const a = 1;", "console.log(a);", "```", "结束"].join("\n"));
    expect(closed).toEqual([
      { type: "paragraph", text: "说明：" },
      {
        type: "code",
        lang: "ts",
        code: "const a = 1;\nconsole.log(a);",
        closed: true,
      },
      { type: "paragraph", text: "结束" },
    ]);

    const streaming = parseMarkdown("```python\ndef f():\n    return 1");
    expect(streaming).toEqual([
      { type: "code", lang: "python", code: "def f():\n    return 1", closed: false },
    ]);

    const noLang = parseMarkdown("```\nplain\n```");
    expect(noLang).toEqual([{ type: "code", lang: null, code: "plain", closed: true }]);
  });

  it("引用块与「- - -」边界：后者是分隔线而不是列表", () => {
    expect(parseMarkdown("> 引用一\n> 引用二")).toEqual([{ type: "blockquote", text: "引用一\n引用二" }]);
    expect(parseMarkdown("- - -")).toEqual([{ type: "hr" }]);
  });
});

describe("markdown：行内解析与安全", () => {
  it("行内代码、加粗、斜体与换行", () => {
    const nodes = parseInline("用 `pnpm test` 跑 **全部** *用例*，\n换行继续");
    expect(nodes.map((node) => node.type)).toEqual([
      "text",
      "code",
      "text",
      "strong",
      "text",
      "em",
      "text",
      "br",
      "text",
    ]);
    const strong = nodes[3];
    if (strong?.type !== "strong") throw new Error("应为加粗节点");
    expect(strong.children).toEqual([{ type: "text", text: "全部" }]);
    const em = nodes[5];
    if (em?.type !== "em") throw new Error("应为斜体节点");
    expect(em.children).toEqual([{ type: "text", text: "用例" }]);
    expect(flattenInline(nodes)).toBe("用 pnpm test 跑 全部 用例，\n换行继续");
  });

  it("下划线强调不误伤 snake_case / 普通标识符", () => {
    const snake = parseInline("foo_bar_baz 与 _强调_ 不同");
    expect(collectTypes(snake)).toContain("em");
    expect(flattenInline(snake)).toBe("foo_bar_baz 与 强调 不同");
    const identifiers = parseInline("some_var_name 和 __init__ 方法");
    expect(flattenInline(identifiers)).toBe("some_var_name 和 __init__ 方法");
  });

  it("HTML 注入只作为纯文本节点存在（不产生任何 HTML 结构）", () => {
    const blocks = parseMarkdown(
      '前文 <script>alert("xss")</script> 与 <img src=x onerror=alert(1)> 结尾',
    );
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.type).toBe("paragraph");
    if (blocks[0]?.type !== "paragraph") throw new Error("应为段落");
    const nodes = parseInline(blocks[0].text);
    expect(nodes.every((node) => node.type === "text")).toBe(true);
    expect(flattenInline(nodes)).toBe('前文 <script>alert("xss")</script> 与 <img src=x onerror=alert(1)> 结尾');
  });

  it("链接只允许 http/https：javascript: / data: 被拒绝并保留为普通文本", () => {
    const good = parseInline("看 [文档](https://example.com/a?b=1&c=2) 吧");
    expect(collectLinks(good)).toEqual(["https://example.com/a?b=1&c=2"]);
    expect(flattenInline(good)).toBe("看 文档 吧");

    for (const dangerous of ["javascript:alert(1)", "data:text/html,<script>1</script>", "file:///etc/passwd", "/relative/path"]) {
      const nodes = parseInline(`[点我](${dangerous})`);
      expect(collectLinks(nodes)).toEqual([]);
      expect(nodes.some((node) => node.type === "link")).toBe(false);
      expect(flattenInline(nodes)).toBe(`[点我](${dangerous})`);
    }

    const htmlInLabel = parseInline("[<b>x</b>](https://example.com)");
    expect(htmlInLabel.some((node) => node.type === "link")).toBe(true);
    expect(flattenInline(htmlInLabel)).toBe("<b>x</b>");
  });

  it("sanitizeHref 只放行 http(s) 绝对地址", () => {
    expect(sanitizeHref("https://example.com")).toBe("https://example.com");
    expect(sanitizeHref("http://localhost:5173/x?y=1")).toBe("http://localhost:5173/x?y=1");
    expect(sanitizeHref("  https://example.com  ")).toBe("https://example.com");
    expect(sanitizeHref("javascript:alert(1)")).toBeNull();
    expect(sanitizeHref("JAVASCRIPT:alert(1)")).toBeNull();
    expect(sanitizeHref("data:text/plain,hi")).toBeNull();
    expect(sanitizeHref("https://example.com/a b")).toBeNull();
    expect(sanitizeHref("")).toBeNull();
  });

  it("未闭合的行内标记按字面文本保留（流式输出不丢字）", () => {
    expect(flattenInline(parseInline("**加粗还没结束"))).toBe("**加粗还没结束");
    expect(flattenInline(parseInline("行内 `代码未闭合"))).toBe("行内 `代码未闭合");
    expect(flattenInline(parseInline("链接 [文字](https://exa"))).toBe("链接 [文字](https://exa");
  });
});
