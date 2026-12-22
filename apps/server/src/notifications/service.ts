/**
 * CT5 软件内通知服务（D-046 ①）：notification_outbox 幂等写入、列表/未读过滤、
 * 单条已读/全部已读。仅软件内通知，不做 SMTP/Webhook（结构可扩展，无定时器）。
 */
import { randomUUID } from "node:crypto";
import {
  ERROR_CODES,
  notificationListQuerySchema,
  notificationListResponseSchema,
  notificationViewSchema,
  type NotificationListQuery,
  type NotificationListResponse,
  type NotificationView,
} from "@nexuscore/contracts";
import type { NotificationOutboxRow, Store } from "../db.js";
import { HttpError } from "../errors.js";
import { loc } from "@nexuscore/contracts";

/** 通知服务构造选项。 */
export interface NotificationServiceOptions {
  store: Store;
  now?: () => string;
  newId?: () => string;
}

/** 通知写入入参。 */
export interface NotifyInput {
  missionId?: string | null;
  kind: string;
  target?: string;
  payload: Record<string, unknown>;
  idempotencyKey?: string;
}

export class NotificationService {
  private readonly store: Store;
  private readonly now: () => string;
  private readonly newId: () => string;

  constructor(options: NotificationServiceOptions) {
    this.store = options.store;
    this.now = options.now ?? (() => new Date().toISOString());
    this.newId = options.newId ?? (() => randomUUID());
  }

  /** 写入一条软件内通知（sent / attempts=1 / sent_at 非空）；同 idempotencyKey 幂等返回既有记录。 */
  notify(input: NotifyInput): NotificationView {
    const ts = this.now();
    const key = input.idempotencyKey ?? `${input.kind}:${input.missionId ?? "global"}:${this.newId()}`;
    const existing = this.store.getNotificationOutboxByKey(key);
    if (existing !== undefined) return this.view(existing);
    const row: NotificationOutboxRow = {
      id: this.newId(),
      mission_id: input.missionId ?? null,
      kind: input.kind,
      target: input.target ?? "in_app",
      payload_json: JSON.stringify(input.payload ?? {}),
      idempotency_key: key,
      status: "sent",
      attempts: 1,
      next_attempt_at: null,
      created_at: ts,
      updated_at: ts,
      sent_at: ts,
    };
    this.store.insertNotificationOutbox(row);
    const inserted = this.store.getNotificationOutbox(row.id) ?? row;
    return this.view(inserted);
  }

  /** 列表：created_at DESC, id DESC；unread=1/true 仅未读；支持 kind 精确/前缀过滤；unread_count 为过滤前未读总数。 */
  list(rawQuery: NotificationListQuery): NotificationListResponse {
    const query = notificationListQuerySchema.parse(rawQuery);
    const rows = this.store.listNotificationOutbox(
      query.mission_id !== undefined ? { missionId: query.mission_id } : undefined,
    );
    const unreadCount = rows.filter((row) => row.status !== "read").length;
    const onlyUnread = query.unread === "1" || query.unread === "true";
    const kindFilter = query.kind;
    const filtered = rows.filter((row) => {
      if (onlyUnread && row.status === "read") return false;
      if (kindFilter !== undefined) {
        if (kindFilter.endsWith(".")) return row.kind.startsWith(kindFilter);
        return row.kind === kindFilter || row.kind.startsWith(`${kindFilter}.`);
      }
      return true;
    });
    const sorted = [...filtered].sort((a, b) => {
      if (a.created_at !== b.created_at) return a.created_at < b.created_at ? 1 : -1;
      if (a.id !== b.id) return a.id < b.id ? 1 : -1;
      return 0;
    });
    return notificationListResponseSchema.parse({
      notifications: sorted.slice(0, query.limit).map((row) => this.view(row)),
      unread_count: unreadCount,
    });
  }

  /** 单条通知；不存在 → 404 NOTIFICATION_NOT_FOUND。 */
  get(id: string): NotificationView {
    return this.view(this.requireRow(id));
  }

  /** 标记单条已读；已读时幂等直接返回。 */
  markRead(id: string): NotificationView {
    const row = this.requireRow(id);
    if (row.status === "read") return this.view(row);
    this.store.updateNotificationOutbox(id, { status: "read", updated_at: this.now() });
    return this.view(this.store.getNotificationOutbox(id) ?? row);
  }

  /** 全部标记已读；返回本次更新条数。 */
  markAllRead(): { updated: number } {
    const rows = this.store.listNotificationOutbox();
    let updated = 0;
    for (const row of rows) {
      if (row.status === "read") continue;
      this.store.updateNotificationOutbox(row.id, { status: "read", updated_at: this.now() });
      updated += 1;
    }
    return { updated };
  }

  /** 未读数（复用列表逻辑）。 */
  countUnread(): number {
    return this.store.listNotificationOutbox().filter((row) => row.status !== "read").length;
  }

  /** 行 → 契约视图：payload_json 解析失败时降级为空对象。 */
  view(row: NotificationOutboxRow): NotificationView {
    let payload: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(row.payload_json);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      payload = {};
    }
    return notificationViewSchema.parse({
      id: row.id,
      mission_id: row.mission_id ?? null,
      kind: row.kind,
      target: row.target,
      payload,
      status: row.status,
      attempts: Number(row.attempts),
      created_at: row.created_at,
      updated_at: row.updated_at,
      sent_at: row.sent_at ?? null,
    });
  }

  private requireRow(id: string): NotificationOutboxRow {
    const row = this.store.getNotificationOutbox(id);
    if (row === undefined) {
      throw new HttpError(ERROR_CODES.NOTIFICATION_NOT_FOUND, loc("通知不存在", "That notification doesn't exist"), loc("检查通知 id", "Check the notification id"));
    }
    return row;
  }
}
