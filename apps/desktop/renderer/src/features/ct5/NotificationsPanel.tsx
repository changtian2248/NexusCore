import { useCallback, useEffect, useRef, useState } from "react";
import type { NotificationView } from "@nexuscore/contracts";
import { ct5Api, ct5ErrorMessage } from "./api.js";
import {
  formatTime,
  notificationDigest,
  notificationKindLabel,
  notificationStatusLabel,
} from "./logic.js";

/**
 * CT5 通知中心（D-046 ①：仅软件内通知）：
 * - 顶部铃铛显示未读数，每 15s 轮询一次未读数（卸载清理 timer）；
 * - 打开面板时 `listNotifications({ limit: 50 })`，支持单条已读 / 全部已读 / 刷新；
 * - 使命类通知可跳转到使命工作空间（onOpenMission）。
 */
export interface NotificationsPanelProps {
  readonly onOpenMission?: (missionId: string) => void;
  /** 可选受控开关；不传则组件内部管理。 */
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
}

const UNREAD_POLL_INTERVAL_MS = 15_000;
const LIST_LIMIT = 50;

function BellIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
      <path d="M13.73 21a2 2 0 0 1-3.46 0" />
    </svg>
  );
}

interface NotificationRowProps {
  readonly item: NotificationView;
  readonly busy: boolean;
  readonly onMarkRead: (item: NotificationView) => void;
  readonly onOpenMission?: (missionId: string) => void;
}

function NotificationRow({ item, busy, onMarkRead, onOpenMission }: NotificationRowProps) {
  const missionId = item.mission_id;
  const unread = item.status !== "read";
  return (
    <li className={`ct5-notif-item${unread ? " is-unread" : " is-read"}`}>
      <div className="ct5-notif-item-top">
        <span className="ct5-tag ct5-tag-accent">{notificationKindLabel(item.kind)}</span>
        <span className="ct5-muted ct5-small">{formatTime(item.created_at)}</span>
        {unread && <span className="ct5-dot" aria-label="未读" />}
      </div>
      <p className="ct5-notif-digest">{notificationDigest(item.payload)}</p>
      <div className="ct5-notif-item-meta">
        <span className="ct5-muted ct5-small">状态：{notificationStatusLabel(item.status)}</span>
        {missionId !== null && (
          <span className="ct5-muted ct5-small">· 使命 {missionId}</span>
        )}
      </div>
      <div className="ct5-notif-item-actions">
        {unread && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={busy}
            onClick={() => onMarkRead(item)}
          >
            标记已读
          </button>
        )}
        {missionId !== null && onOpenMission !== undefined && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => onOpenMission(missionId)}
          >
            查看使命
          </button>
        )}
      </div>
    </li>
  );
}

export function NotificationsPanel({
  onOpenMission,
  open: controlledOpen,
  onOpenChange,
}: NotificationsPanelProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen ?? internalOpen;
  const changeOpen = useCallback(
    (next: boolean): void => {
      if (onOpenChange !== undefined) onOpenChange(next);
      if (controlledOpen === undefined) setInternalOpen(next);
    },
    [controlledOpen, onOpenChange],
  );

  const [notifications, setNotifications] = useState<readonly NotificationView[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [markingAll, setMarkingAll] = useState(false);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 未读数轮询：每 15s 一次；组件卸载时清理 timer。
  useEffect(() => {
    let alive = true;
    const poll = async (): Promise<void> => {
      try {
        const res = await ct5Api.listNotifications({ limit: 1 });
        if (alive) setUnreadCount(res.unread_count);
      } catch {
        /* 未读轮询失败静默；打开面板时再显示错误 */
      }
    };
    void poll();
    const timer = setInterval(() => {
      void poll();
    }, UNREAD_POLL_INTERVAL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);

  const loadList = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const res = await ct5Api.listNotifications({ limit: LIST_LIMIT });
      if (!mountedRef.current) return;
      setNotifications(res.notifications);
      setUnreadCount(res.unread_count);
    } catch (cause) {
      if (!mountedRef.current) return;
      setError(ct5ErrorMessage(cause));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) void loadList();
  }, [open, loadList]);

  const handleMarkRead = useCallback(async (item: NotificationView): Promise<void> => {
    setBusyId(item.id);
    setError(null);
    try {
      const updated = await ct5Api.markNotificationRead(item.id);
      if (!mountedRef.current) return;
      setNotifications((previous) =>
        previous.map((entry) => (entry.id === updated.id ? updated : entry)),
      );
      if (item.status !== "read" && updated.status === "read") {
        setUnreadCount((count) => Math.max(0, count - 1));
      }
    } catch (cause) {
      if (mountedRef.current) setError(ct5ErrorMessage(cause));
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  }, []);

  const handleMarkAll = async (): Promise<void> => {
    if (markingAll) return;
    setMarkingAll(true);
    setError(null);
    try {
      const result = await ct5Api.markAllNotificationsRead();
      if (!mountedRef.current) return;
      setUnreadCount((count) => Math.max(0, count - result.updated));
      await loadList();
    } catch (cause) {
      if (mountedRef.current) setError(ct5ErrorMessage(cause));
    } finally {
      if (mountedRef.current) setMarkingAll(false);
    }
  };

  const handleOpenMission = (missionId: string): void => {
    if (onOpenMission !== undefined) onOpenMission(missionId);
    changeOpen(false);
  };

  return (
    <div className="ct5-notif-wrap" data-testid="ct5-notifications">
      <button
        type="button"
        className={`ct5-notif-bell${open ? " is-open" : ""}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={
          unreadCount > 0 ? `通知中心（${unreadCount} 条未读）` : "通知中心"
        }
        title="通知中心"
        onClick={() => changeOpen(!open)}
      >
        <BellIcon />
        <span>通知</span>
        {unreadCount > 0 && (
          <span className="ct5-notif-count" data-testid="ct5-notif-count">
            {unreadCount > 99 ? "99+" : unreadCount}
          </span>
        )}
      </button>

      {open && (
        <div className="ct5-notif-panel" role="dialog" aria-label="通知中心">
          <div className="ct5-notif-head">
            <div className="ct5-title-row">
              <strong className="ct5-notif-title">通知中心</strong>
              <span className="ct5-tag ct5-tag-accent">
                {unreadCount > 0 ? `未读 ${unreadCount}` : "全部已读"}
              </span>
            </div>
            <div className="ct5-notif-actions">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={markingAll || unreadCount === 0}
                onClick={() => void handleMarkAll()}
              >
                {markingAll ? "处理中…" : "全部已读"}
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={loading}
                onClick={() => void loadList()}
              >
                刷新
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => changeOpen(false)}
              >
                关闭
              </button>
            </div>
          </div>

          {error !== null && (
            <div className="ct5-error-block" role="alert">
              <p>{error}</p>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void loadList()}
              >
                重试
              </button>
            </div>
          )}

          {loading && notifications.length === 0 ? (
            <p className="ct5-muted ct5-notif-empty">加载中…</p>
          ) : notifications.length === 0 ? (
            <p className="ct5-muted ct5-notif-empty">暂无通知。</p>
          ) : (
            <ul className="ct5-notif-list">
              {notifications.map((item) => (
                <NotificationRow
                  key={item.id}
                  item={item}
                  busy={busyId === item.id}
                  onMarkRead={(target) => void handleMarkRead(target)}
                  {...(onOpenMission !== undefined
                    ? { onOpenMission: handleOpenMission }
                    : {})}
                />
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
