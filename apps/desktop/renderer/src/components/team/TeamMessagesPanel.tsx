import { Verify } from "../../features/control/Identity.js";
import { useRef, useState, type FormEvent } from "react";
import type {
  SendTeamMessageBody,
  TeamDelivery,
  TeamDeliveryStatus,
  TeamEvent,
  TeamMessage,
} from "@nexuscore/contracts";
import { fmt, copy } from "../../i18n/index.js";
import { api } from "../../lib/api.js";
import type { TeamDetail } from "../../lib/teamState.js";
import { deliveryStatusLabel, excerpt, shortId } from "../../lib/teamFormat.js";
import type { TeamWorkspaceHook } from "../../lib/useTeamWorkspace.js";
import type { TeamNotifyInput } from "./TeamTasksPanel.js";
import { commonText } from "../../i18n/common.js";

/**
 * 消息面板（M3-FE-02b）：发送消息（私信 / 广播）+ 成员收件箱（筛选 / 修复隔离）+ 消息记录。
 * 写操作统一经 applyAction 包裹（Toast + refresh）。
 */

export interface TeamMessagesPanelProps {
  readonly teamId: string;
  readonly detail: TeamDetail;
  readonly events: readonly TeamEvent[];
  readonly applyAction: TeamWorkspaceHook["applyAction"];
  readonly loadInbox: (
    memberId: string,
    status?: TeamDeliveryStatus,
  ) => Promise<{ deliveries: TeamDelivery[]; cursor: number } | null>;
  readonly notify: (input: TeamNotifyInput) => void;
}

const DELIVERY_STATUSES: readonly TeamDeliveryStatus[] = ["pending", "delivered", "quarantined", "failed"];

const HISTORY_LIMIT = 100;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 从事件派生消息记录（仅 message.created 且 data.message 为对象）。 */
function readMessages(events: readonly TeamEvent[]): { message: TeamMessage; deliveries: number | null }[] {
  const result: { message: TeamMessage; deliveries: number | null }[] = [];
  for (const event of events) {
    if (event.type !== "message.created") continue;
    const raw = event.data["message"];
    if (!isRecord(raw)) continue;
    const message = raw as unknown as TeamMessage;
    if (typeof message.id !== "string" || typeof message.body !== "string") continue;
    const deliveries = event.data["deliveries"];
    result.push({
      message,
      deliveries: Array.isArray(deliveries) ? deliveries.length : null,
    });
  }
  return result.reverse().slice(0, HISTORY_LIMIT);
}

export function TeamMessagesPanel({
  teamId,
  detail,
  events,
  applyAction,
  loadInbox,
  notify,
}: TeamMessagesPanelProps) {
  const { members, team } = detail;
  const readOnly = team.status === "archived" || team.status === "completed";

  const defaultSender = members.find((member) => member.id === team.lead_member_id)?.id ?? members[0]?.id ?? "";
  const [fromId, setFromId] = useState(defaultSender);
  const [kind, setKind] = useState<"dm" | "broadcast">("dm");
  const [toId, setToId] = useState("");
  const [body, setBody] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  // ---- 收件箱 ----
  const [inboxMemberId, setInboxMemberId] = useState(defaultSender);
  const [inboxStatus, setInboxStatus] = useState<"" | TeamDeliveryStatus>("");
  const [inbox, setInbox] = useState<{ deliveries: TeamDelivery[]; cursor: number } | null>(null);
  const [inboxError, setInboxError] = useState<string | null>(null);
  const [loadingInbox, setLoadingInbox] = useState(false);
  /** 收件箱请求代次：切换成员 / 状态时使在途请求的迟到响应失效。 */
  const inboxReqRef = useRef(0);
  const [repairing, setRepairing] = useState(false);

  const recipients = members.filter((member) => member.id !== fromId);
  const effectiveTo = recipients.some((member) => member.id === toId) ? toId : (recipients[0]?.id ?? "");

  const memberName = (id: string | null): string => {
    if (id === null || id.length === 0) return copy.team.tasks.assigneeNone;
    return members.find((member) => member.id === id)?.name ?? shortId(id);
  };

  const handleSend = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (sending || readOnly) return;
    const trimmed = body.trim();
    if (fromId.length === 0) {
      setFormError(copy.team.messages.errors.senderRequired);
      return;
    }
    if (trimmed.length === 0) {
      setFormError(copy.team.messages.errors.bodyRequired);
      return;
    }
    if (kind === "dm" && effectiveTo.length === 0) {
      setFormError(copy.team.messages.errors.recipientRequired);
      return;
    }
    const payload: SendTeamMessageBody =
      kind === "dm"
        ? { from_member_id: fromId, kind, to_member_id: effectiveTo, body: trimmed }
        : { from_member_id: fromId, kind, body: trimmed };
    setFormError(null);
    setSending(true);
    const result = await applyAction(() => api.sendTeamMessage(teamId, payload), undefined);
    setSending(false);
    if (result === null) return; // 失败：保留输入
    notify(
      result.deduped
        ? { kind: "info", message: copy.team.messages.dedupedToast }
        : {
            kind: "success",
            message: fmt(copy.team.messages.sentToast, { count: result.deliveries.length }),
          },
    );
    setBody("");
  };

  const refreshInbox = async (memberId: string, status: "" | TeamDeliveryStatus): Promise<void> => {
    if (memberId.length === 0) return;
    const seq = ++inboxReqRef.current;
    setLoadingInbox(true);
    const result = await loadInbox(memberId, status === "" ? undefined : status);
    if (seq !== inboxReqRef.current) return; // 过期响应：不改数据 / 错误 / loading
    setLoadingInbox(false);
    if (result === null) {
      setInboxError(copy.team.messages.inboxLoadFailed);
      return;
    }
    setInboxError(null);
    setInbox(result);
  };

  const handleRepair = async (): Promise<void> => {
    if (repairing || readOnly || inboxMemberId.length === 0) return;
    setRepairing(true);
    const res = await applyAction(() => api.repairInbox(teamId, inboxMemberId), undefined);
    setRepairing(false);
    if (res === null) return;
    notify({
      kind: res.repaired > 0 ? "success" : "info",
      message: fmt(copy.team.messages.repairResult, { repaired: res.repaired, remaining: res.remaining }),
    });
    await refreshInbox(inboxMemberId, inboxStatus);
  };

  const history = readMessages(events);

  return (
    <div className="team-panel team-messages-layout" data-testid="team-tab-panel-messages">
      <div className="team-messages-left">
        <form className="card team-msg-form" onSubmit={(event) => void handleSend(event)}>
          <h3 className="field-label">{copy.team.messages.sendTitle}</h3>
          <div className="team-task-form-grid">
            <label className="field">
              <span className="field-label">{copy.team.messages.senderLabel}</span>
              <select
                className="select"
                value={fromId}
                disabled={readOnly || sending || members.length === 0}
                onChange={(event) => setFromId(event.target.value)}
                data-testid="team-msg-from"
              >
                {members.map((member) => (
                  <option key={member.id} value={member.id}>
                    {member.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field-label">{copy.team.messages.kindLabel}</span>
              <select
                className="select"
                value={kind}
                disabled={readOnly || sending}
                onChange={(event) => setKind(event.target.value === "broadcast" ? "broadcast" : "dm")}
                data-testid="team-msg-kind"
              >
                <option value="dm">{copy.team.messages.kindDm}</option>
                <option value="broadcast">{copy.team.messages.kindBroadcast}</option>
              </select>
            </label>
            {kind === "dm" && (
              <label className="field">
                <span className="field-label">{copy.team.messages.recipientLabel}</span>
                {recipients.length === 0 ? (
                  <span className="form-note">{copy.team.messages.noOtherMembers}</span>
                ) : (
                  <select
                    className="select"
                    value={effectiveTo}
                    disabled={readOnly || sending}
                    onChange={(event) => setToId(event.target.value)}
                    data-testid="team-msg-to"
                  >
                    {recipients.map((member) => (
                      <option key={member.id} value={member.id}>
                        {member.name}
                      </option>
                    ))}
                  </select>
                )}
              </label>
            )}
          </div>

          <label className="field">
            <span className="field-label">{copy.team.messages.bodyLabel}</span>
            <textarea
              className="text-input team-textarea"
              value={body}
              placeholder={copy.team.messages.bodyPlaceholder}
              disabled={readOnly || sending}
              onChange={(event) => setBody(event.target.value)}
              data-testid="team-msg-body"
            />
          </label>

          {kind === "broadcast" && <p className="form-note">{copy.team.messages.broadcastHint}</p>}
          {formError !== null && <p className="team-error-text">{formError}</p>}
          {readOnly && <p className="form-note">{copy.team.messages.readOnlyHint}</p>}

          <div className="team-form-row">
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={readOnly || sending || members.length === 0 || (kind === "dm" && recipients.length === 0)}
              data-testid="team-msg-send"
            >
              {sending ? copy.team.messages.sending : copy.team.messages.send}
            </button>
          </div>
        </form>

        <section className="card team-msg-history">
          <h3 className="field-label">{copy.team.messages.historyTitle}</h3>
          {history.length === 0 ? (
            <p className="team-empty" data-testid="team-messages-empty">
              {copy.team.messages.empty}
            </p>
          ) : (
            <div className="team-msg-list" data-testid="team-messages-history">
              {history.map(({ message, deliveries }) => (
                <article key={message.id} className="team-msg-item">
                  <p className="team-msg-head">
                    <span className="team-msg-sender">{memberName(message.from_member_id)}</span>
                    <span className="team-badge team-badge-muted">
                      {message.kind === "broadcast"
                        ? copy.team.messages.kindBroadcast
                        : copy.team.messages.kindDm}
                    </span>
                    {message.auto_reply && (
                      <span className="team-badge team-badge-warn">
                        {copy.team.messages.autoReplyBadge}
                      </span>
                    )}
                    {deliveries !== null && (
                      <span className="team-msg-count">
                        {fmt(copy.team.messages.deliveryCount, { count: deliveries })}
                      </span>
                    )}
                  </p>
                  <Verify teamId={teamId} id={message.id} />
                  <p className="team-msg-body">{excerpt(message.body, 120)}</p>
                </article>
              ))}
            </div>
          )}
        </section>
      </div>

      <section className="card team-inbox">
        <h3 className="field-label">{copy.team.messages.inboxTitle}</h3>
        <div className="team-task-form-grid">
          <label className="field">
            <span className="field-label">{copy.team.messages.memberSelectLabel}</span>
            <select
              className="select"
              value={inboxMemberId}
              onChange={(event) => {
                setInboxMemberId(event.target.value);
                inboxReqRef.current += 1; // 使在途请求失效
                setLoadingInbox(false);
                setInbox(null);
                setInboxError(null);
              }}
              data-testid="team-inbox-member"
            >
              {members.map((member) => (
                <option key={member.id} value={member.id}>
                  {member.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="field-label">{copy.team.messages.statusFilterLabel}</span>
            <select
              className="select"
              value={inboxStatus}
              onChange={(event) => {
                setInboxStatus(event.target.value as "" | TeamDeliveryStatus);
                inboxReqRef.current += 1; // 使在途请求失效
                setLoadingInbox(false);
                setInbox(null);
                setInboxError(null);
              }}
              data-testid="team-inbox-status"
            >
              <option value="">{copy.team.messages.filterAll}</option>
              {DELIVERY_STATUSES.map((status) => (
                <option key={status} value={status}>
                  {deliveryStatusLabel(status)}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="team-form-row">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={loadingInbox || inboxMemberId.length === 0}
            onClick={() => void refreshInbox(inboxMemberId, inboxStatus)}
            data-testid="team-inbox-load"
          >
            {loadingInbox ? copy.team.messages.loadingInbox : copy.team.messages.loadInbox}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={readOnly || repairing || inboxMemberId.length === 0}
            onClick={() => void handleRepair()}
            data-testid="team-inbox-repair"
          >
            {repairing ? copy.team.messages.repairing : copy.team.messages.repair}
          </button>
        </div>

        {inboxError !== null && <p className="team-error-text">{inboxError}</p>}

        {inbox !== null && (
          <p className="form-note" data-testid="team-inbox-cursor">
            cursor {inbox.cursor}
          </p>
        )}

        {inbox === null ? (
          <p className="form-note">{copy.team.messages.inboxHint}</p>
        ) : inbox.deliveries.length === 0 ? (
          <p className="team-empty" data-testid="team-inbox-empty">
            {copy.team.messages.emptyInbox}
          </p>
        ) : (
          <div className="team-inbox-list" data-testid="team-inbox-list">
            {inbox.deliveries.map((delivery) => (
              <article key={delivery.id} className="team-inbox-item">
                <p className="team-inbox-head">
                  <span>#{delivery.seq}</span>
                  <span className={`team-badge team-badge-${delivery.status === "quarantined" || delivery.status === "failed" ? "error" : delivery.status === "delivered" ? "ok" : "muted"}`}>
                    {deliveryStatusLabel(delivery.status)}
                  </span>
                  <span>{delivery.delivered_at ?? copy.usage.empty}</span>
                  <span className="team-inbox-msg">{shortId(delivery.message_id)}</span>
                </p>
                {(delivery.wake_attempts ?? 0) > 0 || delivery.next_attempt_at ? (
                  <p className="team-error-text">
                    {delivery.status === "failed"
                      ? fmt(copy.team.messages.wakeFailed, { count: delivery.wake_attempts ?? 0 })
                      : fmt(copy.team.messages.wakeBackoff, {
                          count: delivery.wake_attempts ?? 0,
                          next: delivery.next_attempt_at ? fmt(copy.team.messages.wakeNext, { at: delivery.next_attempt_at }) : "",
                        })}
                    {typeof delivery.last_error?.["message"] === "string"
                      ? fmt(copy.team.messages.wakeLastError, { message: delivery.last_error["message"] })
                      : ""}
                  </p>
                ) : null}
                {delivery.validation_error !== null && (
                  <p className="team-error-text">
                    {copy.team.messages.validationError}{commonText.colon}{delivery.validation_error}
                  </p>
                )}
              </article>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
