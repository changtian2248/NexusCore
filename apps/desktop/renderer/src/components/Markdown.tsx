import { useMemo, useState, type ReactNode } from "react";
import {
  parseInline,
  parseMarkdown,
  type HeadingLevel,
  type InlineNode,
  type MarkdownBlock,
  type MarkdownList,
} from "../lib/markdown.js";
import { deskText } from "../features/desk/strings.js";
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
      case "strike":
        return <s key={index}>{renderInline(node.children)}</s>;
      case "image":
        return <RemoteImage key={index} alt={node.alt} src={node.src} />;
      case "br":
        return <br key={index} />;
      default:
        return null;
    }
  });
}

/**
 * D4：模型给的图片默认不自动联网。占位写清来源主机，用户点了才加载——
 * 不然一条消息就能让桌面去敲任意地址，顺带把「你看了这条」报出去。
 */
function RemoteImage({ alt, src }: { readonly alt: string; readonly src: string }) {
  const [shown, setShown] = useState(false);
  const [failed, setFailed] = useState(false);
  let host = src;
  try { host = new URL(src).host; } catch { /* sanitizeHref 过了，理论上不会 */ }
  if (failed) return <span className="md-image-note">{deskText.md.imageFailed(host)}</span>;
  if (!shown) {
    return (
      <button type="button" className="md-image-placeholder" onClick={() => setShown(true)} title={src}>
        <span aria-hidden="true">▦</span>
        <span>{alt || deskText.md.image}</span>
        <span className="md-image-host">{deskText.md.imageLoad(host)}</span>
      </button>
    );
  }
  return <img className="md-image" src={src} alt={alt} loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)} />;
}

function ListView({ list }: { readonly list: MarkdownList }) {
  const items = list.items.map((item, index) => (
    <li key={index} className={item.checked !== null ? "md-task" : undefined}>
      {item.checked !== null && (
        <input type="checkbox" checked={item.checked} disabled aria-label={item.checked ? deskText.md.done : deskText.md.todo} />
      )}
      <span className={item.checked ? "md-task-done" : undefined}>{renderInline(parseInline(item.text))}</span>
      {item.sublist !== null && <ListView list={item.sublist} />}
    </li>
  ));
  return list.ordered ? <ol className="md-list" start={list.start}>{items}</ol> : <ul className="md-list">{items}</ul>;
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
    case "list":
      return <ListView list={block} />;
    case "table":
      return (
        <div className="md-table-wrap" tabIndex={0} role="region" aria-label={deskText.md.table}>
          <table className="md-table">
            <thead>
              <tr>{block.header.map((cell, c) => (
                <th key={c} style={block.align[c] ? { textAlign: block.align[c] } : undefined}>{renderInline(parseInline(cell))}</th>
              ))}</tr>
            </thead>
            <tbody>
              {block.rows.map((row, r) => (
                <tr key={r}>{row.map((cell, c) => (
                  <td key={c} style={block.align[c] ? { textAlign: block.align[c] } : undefined}>{renderInline(parseInline(cell))}</td>
                ))}</tr>
              ))}
            </tbody>
          </table>
        </div>
      );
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
