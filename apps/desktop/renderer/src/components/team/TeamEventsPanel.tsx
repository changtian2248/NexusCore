import { useState } from "react";
import type { TeamEvent } from "@nexuscore/contracts";
import { dateLocale, fmt, copy  } from "../../i18n/index.js";
import { excerpt } from "../../lib/teamFormat.js";

/**
 * 事件面板（M3-FE-02b）：纯展示组件，倒序显示事件流并支持手动刷新。
 */

export interface TeamEventsPanelProps {
  readonly events: readonly TeamEvent[];
  readonly onRefresh: () => Promise<void>;
}

const EVENT_LIMIT = 200;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** 按事件类型生成可读摘要。 */
function summarize(event: TeamEvent): string {
  const data = event.data;
  const type = event.type;

  if (type === "message.created") {
    const message = data["message"];
    if (isRecord(message)) return text(message["body"]);
  }

  if (type === "task.created" || type === "task.updated" || type === "task.status") {
    const task = data["task"];
    if (isRecord(task)) {
      const title = text(task["title"]);
      const status = text(task["status"]);
      return [title, status].filter((part) => part.length > 0).join(" · ");
    }
  }

  if (type === "member.created" || type === "member.updated" || type === "member.status") {
    const member = data["member"];
    if (isRecord(member)) {
      const name = text(member["name"]);
      const status = text(member["status"]);
      return [name, status].filter((part) => part.length > 0).join(" · ");
    }
  }

  if (type.startsWith("team.")) {
    const team = data["team"];
    if (isRecord(team)) {
      const name = text(team["name"]);
      const status = text(team["status"]);
      return [name, status].filter((part) => part.length > 0).join(" · ");
    }
    const limit = data["limit"];
    if (typeof limit === "string" || typeof limit === "number") return String(limit);
  }

  if (type === "attempt.created" || type === "attempt.status") {
    const attempt = data["attempt"];
    if (isRecord(attempt)) {
      const status = text(attempt["status"]);
      const no = attempt["attempt_no"];
      return [typeof no === "number" ? `#${no}` : "", status].filter((part) => part.length > 0).join(" · ");
    }
    return text(data["status"]);
  }

  if (type === "mailbox.quarantined" || type === "mailbox.repaired") {
    const member = data["member"];
    const name = isRecord(member) ? text(member["name"]) : text(data["member_id"]);
    const count = data["count"] ?? data["repaired"] ?? data["remaining"];
    return [name, typeof count === "number" ? String(count) : ""]
      .filter((part) => part.length > 0)
      .join(" · ");
  }

  if (type === "delivery.updated") {
    const delivery = data["delivery"];
    if (isRecord(delivery)) {
      const status = text(delivery["status"]);
      const seq = delivery["seq"];
      return [typeof seq === "number" ? `#${seq}` : "", status]
        .filter((part) => part.length > 0)
        .join(" · ");
    }
  }

  try {
    return JSON.stringify(data) ?? "";
  } catch {
    return copy.team.events.unknown;
  }
}

export function TeamEventsPanel({ events, onRefresh }: TeamEventsPanelProps) {
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);

  const handleRefresh = async (): Promise<void> => {
    if (refreshing) return;
    setRefreshing(true);
    setRefreshError(null);
    try {
      await onRefresh();
    } catch (error) {
      setRefreshError(error instanceof Error ? error.message : String(error));
    } finally {
      setRefreshing(false);
    }
  };

  const ordered = events.slice().reverse().slice(0, EVENT_LIMIT);

  return (
    <div className="team-panel" data-testid="team-tab-panel-events">
      <div className="team-events-head">
        <h3 className="field-label">{copy.team.events.title}</h3>
        <span className="team-events-total">{fmt(copy.team.events.total, { count: events.length })}</span>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={refreshing}
          onClick={() => void handleRefresh()}
          data-testid="team-events-refresh"
        >
          {refreshing ? copy.team.events.refreshing : copy.team.events.refresh}
        </button>
      </div>

      {refreshError !== null && (
        <p className="team-error-text" role="alert">{refreshError}</p>
      )}
      {ordered.length === 0 ? (
        <p className="team-empty" data-testid="team-events-empty">
          {copy.team.events.empty}
        </p>
      ) : (
        <div className="team-events-list" data-testid="team-events-list">
          {ordered.map((event) => (
            <article key={event.seq} className="team-event-item">
              <span className="team-event-seq">#{event.seq}</span>
              <span className="team-event-time" title={event.ts}>
                {new Date(event.ts).toLocaleTimeString(dateLocale(), { hour12: false })}
              </span>
              <span className="team-badge team-badge-muted">{event.type}</span>
              <span className="team-event-summary">{excerpt(summarize(event), 140)}</span>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
