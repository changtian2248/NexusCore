import { useInterfaceSound } from "../../lib/interfaceSounds.js";
import { inline } from "../../i18n/inline.js";
import { useCallback, useEffect, useRef, useState } from "react";
import type { NotificationView } from "@nexuscore/contracts";
import { AlertTriangleIcon, CheckIcon, GaugeIcon, LayersIcon, MessageSquareIcon, ShieldIcon, SparklesIcon } from "../../components/Icons.js";
import { notificationText as nt, ui } from "./strings.js";
import { Loading, Retry } from "./WorkspaceUI.js";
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
  return <MessageSquareIcon size={15} />;
}

function RelativeTime({ value }: { value: string }) {
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(value)) / 1000));
  const absolute = formatTime(value);
  const relative = nt.relative(seconds);
  return <time className="ct5-muted ct5-small" dateTime={value} title={absolute}>{relative}</time>;
}

function NotificationKindIcon({ kind }: { kind: string }) {
  if (/fail|error|exhaust|block/.test(kind)) return <AlertTriangleIcon size={14} />;
  if (kind.startsWith("decision")) return <MessageSquareIcon size={14} />;
  if (kind.startsWith("budget")) return <GaugeIcon size={14} />;
  if (kind.startsWith("review")) return <ShieldIcon size={14} />;
  if (kind.startsWith("mission.completed")) return <CheckIcon size={14} />;
  if (kind.startsWith("mission.paused")) return <LayersIcon size={14} />;
  return <SparklesIcon size={14} />;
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
        <span className="ct5-notif-kind-icon"><NotificationKindIcon kind={item.kind} /></span>
        <span className="ct5-tag ct5-tag-accent">{notificationKindLabel(item.kind)}</span>
        <RelativeTime value={item.created_at} />
        {unread && <span className="ct5-dot" aria-label={inline.notifications.unread} />}
      </div>
      <p className="ct5-notif-digest">{notificationDigest(item.payload)}</p>
      <div className="ct5-notif-item-meta">
        <span className="ct5-muted ct5-small">{inline.notifications.status(notificationStatusLabel(item.status))}</span>
        {missionId !== null && (
          <span className="ct5-muted ct5-small">{inline.notifications.mission(missionId)}</span>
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
            {inline.notifications.markRead}
          </button>
        )}
        {missionId !== null && onOpenMission !== undefined && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => onOpenMission(missionId)}
          >
            {inline.notifications.openMission}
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
  const lastUnread = useRef<number | undefined>(undefined);
  const unreadEpoch = useRef(0);
  const playSound = useInterfaceSound();
  const playSoundRef = useRef(playSound);
  playSoundRef.current = playSound;
  const receiveCount = useCallback((count: number, epoch?: number) => {
    if (epoch !== undefined && epoch !== unreadEpoch.current) return;
    if (lastUnread.current !== undefined && count > lastUnread.current) playSoundRef.current("notify");
    lastUnread.current = count;
    setUnreadCount(count);
  }, []);
  useEffect(() => {
    if (lastUnread.current !== undefined) lastUnread.current = unreadCount;
  }, [unreadCount]);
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
      const epoch = unreadEpoch.current;
      try {
        const res = await ct5Api.listNotifications({ limit: 1 });
        if (alive) receiveCount(res.unread_count, epoch);
      } catch {
        /* 未读轮询失败静默；打开面板时再显示错误 */
      }
    };
    void poll();
    // D13：通知没有推送通道（服务端缺口），轮询只能当兜底——
    // 窗口藏着就不拉，回来时立刻拉一次。
    const timer = setInterval(() => {
      if (!document.hidden) void poll();
    }, UNREAD_POLL_INTERVAL_MS);
    const onVisible = () => { if (!document.hidden) void poll(); };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      alive = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [receiveCount]);

  const loadList = useCallback(async (): Promise<void> => {
    const epoch = unreadEpoch.current;
    setLoading(true);
    setError(null);
    try {
      const res = await ct5Api.listNotifications({ limit: LIST_LIMIT });
      if (!mountedRef.current) return;
      setNotifications(res.notifications);
      receiveCount(res.unread_count, epoch);
    } catch (cause) {
      if (!mountedRef.current) return;
      setError(ct5ErrorMessage(cause));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [receiveCount]);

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
        unreadEpoch.current += 1;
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
      unreadEpoch.current += 1;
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
        aria-label={nt.label(unreadCount)}
        title={inline.notifications.title}
        onClick={() => changeOpen(!open)}
      >
        <BellIcon />
        <span>{nt.bell}</span>
        {unreadCount > 0 && (
          <span className="ct5-notif-count" data-testid="ct5-notif-count">
            {unreadCount > 99 ? "99+" : unreadCount}
          </span>
        )}
      </button>

      {open && (
        <div className="ct5-notif-panel" role="dialog" aria-modal="false" aria-label={nt.title}>
        <div className="ct5-notif-head">
          <div className="ct5-title-row">
            <strong className="ct5-notif-title">{nt.title}</strong>
            <span className="ct5-tag ct5-tag-accent">{unreadCount > 0 ? `${nt.unread} ${unreadCount}` : nt.read}</span>
          </div>
          <div className="ct5-notif-actions">
            <button type="button" className="btn btn-secondary btn-sm" disabled={markingAll || unreadCount === 0} onClick={() => void handleMarkAll()}>
              {markingAll ? ui.processing : nt.all}
            </button>
            <button type="button" className="btn btn-secondary btn-sm" disabled={loading} onClick={() => void loadList()}>{ui.refresh}</button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => changeOpen(false)}>{ui.close}</button>
          </div>
        </div>
        {error !== null && <Retry message={error} retry={() => void loadList()} />}
        {loading && notifications.length === 0 ? <Loading /> : notifications.length === 0 ? (
          <p className="ct5-muted ct5-notif-empty">{nt.empty}</p>
        ) : (
          <ul className="ct5-notif-list">
            {notifications.map((item) => <NotificationRow key={item.id} item={item} busy={busyId === item.id}
              onMarkRead={(target) => void handleMarkRead(target)} {...(onOpenMission ? { onOpenMission: handleOpenMission } : {})} />)}
          </ul>
        )}
        </div>
      )}
    </div>
  );
}
