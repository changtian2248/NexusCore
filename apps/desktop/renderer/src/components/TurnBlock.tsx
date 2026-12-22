import { memo, type ReactNode } from "react";
import { useLocale } from "../i18n/locale.js";
import type { TurnError } from "@nexuscore/contracts";
import { fmt, copy } from "../i18n/index.js";
import type { TurnItemState, TurnState } from "../lib/eventStore.js";
import { formatUsageLine } from "../lib/format.js";
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  CircleSlashIcon,
  InfoIcon,
  LogoMark,
} from "./Icons.js";
import { Markdown } from "./Markdown.js";
import { ReasoningBlock } from "./ReasoningBlock.js";
import { ToolCard } from "./ToolCard.js";

export function UserBubble({ text }: { readonly text: string }) {
  return (
    <div className="user-row">
      <div className="user-bubble" aria-label={copy.timeline.userLabel}>
        {text}
      </div>
    </div>
  );
}

function TypingDots() {
  return (
    <span className="typing-dots" aria-hidden="true">
      <i />
      <i />
      <i />
    </span>
  );
}

function ErrorDetails({ error }: { readonly error: TurnError | null }) {
  if (error === null) return null;
  return (
    <div className="turn-error-details">
      <p className="turn-error-message">{error.message}</p>
      {error.hint !== null && error.hint.length > 0 && (
        <p className="turn-error-hint">{error.hint}</p>
      )}
      <code className="error-code">{fmt(copy.turn.errorCode, { code: error.code })}</code>
    </div>
  );
}

function FailedCard({ error }: { readonly error: TurnError | null }) {
  return (
    <div className="turn-error-card" role="alert">
      <span className="turn-error-icon" aria-hidden="true">
        <AlertCircleIcon size={16} />
      </span>
      <div className="turn-error-body">
        <p className="turn-error-title">{copy.turn.failedTitle}</p>
        <ErrorDetails error={error} />
      </div>
    </div>
  );
}

function StatusBar({
  tone,
  icon,
  title,
  body,
  error,
}: {
  readonly tone: "neutral" | "warning";
  readonly icon: ReactNode;
  readonly title: string;
  readonly body: string;
  readonly error: TurnError | null;
}) {
  return (
    <div className={`turn-status-bar turn-status-${tone}`} role="status">
      <span className="turn-status-icon" aria-hidden="true">
        {icon}
      </span>
      <div className="turn-status-body">
        <p className="turn-status-title">{title}</p>
        <p className="turn-status-text">{body}</p>
        <ErrorDetails error={error} />
      </div>
    </div>
  );
}

function TurnOutcome({ turn }: { readonly turn: TurnState }) {
  switch (turn.status) {
    case "running":
    case "succeeded":
      return null;
    case "failed":
      return <FailedCard error={turn.error} />;
    case "cancelled":
      return (
        <StatusBar
          tone="neutral"
          icon={<CircleSlashIcon size={15} />}
          title={copy.turn.cancelledTitle}
          body={copy.turn.cancelledBody}
          error={turn.error}
        />
      );
    case "interrupted":
      return (
        <StatusBar
          tone="warning"
          icon={<AlertTriangleIcon size={15} />}
          title={copy.turn.interruptedTitle}
          body={copy.turn.interruptedBody}
          error={turn.error}
        />
      );
    case "unknown":
      return (
        <StatusBar
          tone="neutral"
          icon={<InfoIcon size={15} />}
          title={copy.turn.unknownTitle}
          body={copy.turn.unknownBody}
          error={turn.error}
        />
      );
    default:
      return null;
  }
}

function TurnItem({
  item,
  running,
}: {
  readonly item: TurnItemState;
  readonly running: boolean;
}) {
  switch (item.kind) {
    case "reasoning":
      return <ReasoningBlock item={item} streaming={running} />;
    case "text":
      return (
        <div className="turn-text">
          <Markdown source={item.text} />
        </div>
      );
    case "tool":
      return <ToolCard item={item} />;
    default:
      return null;
  }
}

/** 一轮对话：用户气泡 + 助手输出（推理 / 文本 / 工具）+ 结束状态 + 用量。 */
/**
 * D13：轮次对象没变就不重渲染。流式时只有最后一轮在动，
 * 前面几十轮连 Markdown 解析都不该再跑。语言订阅在里面，切语言照样更新。
 */
export const TurnBlock = memo(function TurnBlock({ turn }: { readonly turn: TurnState }) {
  useLocale();
  const running = turn.status === "running";
  return (
    <article className="turn" aria-label={fmt(copy.turn.ordinal, { n: turn.ordinal })}>
      {turn.userMessage !== null && <UserBubble text={turn.userMessage.text} />}
      <div className="assistant-block">
        <div className="assistant-avatar" aria-hidden="true">
          <LogoMark size={15} />
        </div>
        <div className="assistant-body">
          {turn.items.length > 0 && (
            <div className="assistant-items">
              {turn.items.map((item) => (
                <TurnItem key={item.id} item={item} running={running} />
              ))}
            </div>
          )}
          {running && (
            <div className="turn-running" role="status">
              {turn.items.length === 0 ? <TypingDots /> : <span className="stream-caret" aria-hidden="true" />}
              <span>{copy.turn.running}</span>
            </div>
          )}
          <TurnOutcome turn={turn} />
          {turn.usage !== null && (
            <div className="turn-usage" aria-label={copy.turn.usageAria}>
              {formatUsageLine(turn.usage)}
            </div>
          )}
        </div>
      </div>
    </article>
  );
});
