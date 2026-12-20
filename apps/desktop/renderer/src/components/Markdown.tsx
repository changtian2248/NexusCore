import { useMemo, type ReactNode } from "react";
import {
  parseInline,
  parseMarkdown,
  type HeadingLevel,
  type InlineNode,
  type MarkdownBlock,
} from "../lib/markdown.js";
import { CopyButton } from "./CopyButton.js";

function renderInline(nodes: readonly InlineNode[]): ReactNode[] {
  return nodes.map((node, index) => {
    switch (node.type) {
      case "text":
        return <span key={index}>{node.text}</span>;
      case "code":
        return (
          <code key={index} className="md-inline-code">
            {node.text}
          </code>
        );
      case "strong":
        return <strong key={index}>{renderInline(node.children)}</strong>;
      case "em":
        return <em key={index}>{renderInline(node.children)}</em>;
      case "link":
        return (
          <a
            key={index}
            className="md-link"
            href={node.href}
            target="_blank"
            rel="noopener noreferrer"
          >
            {renderInline(node.children)}
          </a>
        );
      case "br":
        return <br key={index} />;
      default:
        return null;
    }
  });
}

function headingTag(level: HeadingLevel): "h1" | "h2" | "h3" | "h4" | "h5" | "h6" {
  switch (level) {
    case 1:
      return "h1";
    case 2:
      return "h2";
    case 3:
      return "h3";
    case 4:
      return "h4";
    case 5:
      return "h5";
    default:
      return "h6";
  }
}

function CodeBlock({
  lang,
  code,
  closed,
}: {
  readonly lang: string | null;
  readonly code: string;
  readonly closed: boolean;
}) {
  return (
    <div className={`md-code-block${closed ? "" : " is-streaming"}`}>
      <div className="md-code-head">
        <span className="md-code-lang">{lang ?? "text"}</span>
        <CopyButton text={code} className="md-code-copy" />
      </div>
      <pre className="md-code-pre">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function Block({ block }: { readonly block: MarkdownBlock }) {
  switch (block.type) {
    case "paragraph":
      return <p className="md-p">{renderInline(parseInline(block.text))}</p>;
    case "heading": {
      const Tag = headingTag(block.level);
      return <Tag className="md-heading">{renderInline(parseInline(block.text))}</Tag>;
    }
    case "code":
      return <CodeBlock lang={block.lang} code={block.code} closed={block.closed} />;
    case "list": {
      const items = block.items.map((item, index) => (
        <li key={index}>{renderInline(parseInline(item))}</li>
      ));
      return block.ordered ? (
        <ol className="md-list" start={block.start}>
          {items}
        </ol>
      ) : (
        <ul className="md-list">{items}</ul>
      );
    }
    case "blockquote":
      return <blockquote className="md-quote">{renderInline(parseInline(block.text))}</blockquote>;
    case "hr":
      return <hr className="md-hr" />;
    default:
      return null;
  }
}

/** 渲染助手文本消息：纯 React 节点输出，不注入 HTML，天然防 XSS。 */
export function Markdown({ source }: { readonly source: string }) {
  const blocks = useMemo(() => parseMarkdown(source), [source]);
  return (
    <div className="md">
      {blocks.map((block, index) => (
        <Block key={index} block={block} />
      ))}
    </div>
  );
}
