/** D4 呈现：表格可横滚、任务清单只读、图片默认不联网。 */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "./Markdown.js";

describe("Markdown 呈现", () => {
  it("表格进可滚动 region，对齐落到样式", () => {
    const html = renderToStaticMarkup(<Markdown source={"| a | b |\n|---|--:|\n| 1 | 2 |"} />);
    expect(html).toContain("<table");
    expect(html).toContain('role="region"');
    expect(html).toContain("right");
  });
  it("图片默认不自动加载，只给占位和来源主机", () => {
    const html = renderToStaticMarkup(<Markdown source="![截图](https://tracker.example.com/x.png)" />);
    expect(html).not.toContain("<img");
    expect(html).toContain("tracker.example.com");
  });
  it("脚本当文字，任务复选框禁用", () => {
    const html = renderToStaticMarkup(<Markdown source={"<script>alert(1)</script>\n\n- [x] 完成"} />);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain('type="checkbox"');
    expect(html).toContain("disabled");
  });
});
