// CT5-BE-02：软件内通知服务 + HTTP 路由 + 使命事件钩子（D-046 ①）。
// 服务级用临时 Store；HTTP 级用真实 createApp + 临时 dataDir（各 worker 关闭）。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  ERROR_CODES,
  notificationListQuerySchema,
  notificationListResponseSchema,
  notificationReadAllResponseSchema,
  notificationReadResponseSchema,
  notificationViewSchema,
} from "@nexuscore/contracts";
import { createApp, type AppHandle } from "../src/app.js";
import { Store, type NotificationOutboxRow } from "../src/db.js";
import { HttpError } from "../src/errors.js";
import { NotificationService, type NotificationServiceOptions } from "../src/notifications/service.js";

const TOKEN = "test-token";
const roots: string[] = [];
const booted: AppHandle[] = [];
const closables: { close(): void }[] = [];

after(async () => {
  for (const app of booted) {
    try {
      await app.close();
    } catch {
      // 已由用例内显式关闭过，忽略二次关闭错误。
    }
  }
  booted.length = 0;
  for (const item of closables) {
    try {
      item.close();
    } catch {
      // 已关闭。
    }
  }
  closables.length = 0;
  for (const dir of roots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 个别临时目录仍被占用时不让清理拖垮整组。
    }
  }
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

interface Booted {
  app: AppHandle;
  base: string;
  dir: string;
}

async function boot(): Promise<Booted> {
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-ct5-notifications-"));
  roots.push(dir);
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    undefined,
    {
      teams: { startWorker: false },
      missions: { startWorker: false },
      nxm: { memory: { now: () => "2026-03-01T00:00:00.000Z" } },
      nxmAutomation: { startWorker: false },
    },
  );
  const address = app.server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("没绑上端口");

  const originalClose = app.close.bind(app);
  let closed = false;
  app.close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await originalClose();
  };
  booted.push(app);
  return { app, base: `http://127.0.0.1:${address.port}`, dir };
}

async function api(
  b: Booted,
  method: string,
  path: string,
  options: { body?: unknown; token?: string | null } = {},
): Promise<{ status: number; json: Json }> {
  const headers: Record<string, string> = {};
  if (options.token !== null) headers["authorization"] = `Bearer ${options.token ?? TOKEN}`;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) init.body = JSON.stringify(options.body);
  const response = await fetch(`${b.base}${path}`, init);
  return { status: response.status, json: (await response.json()) as Json };
}

function errorCode(json: Json): string {
  return json.error.code as string;
}

function expectHttpError(fn: () => unknown, code: string, status?: number): void {
  try {
    fn();
  } catch (error) {
    assert.equal(error instanceof HttpError, true, `期望 HttpError，实际 ${String(error)}`);
    const httpError = error as HttpError;
    assert.equal(httpError.code, code);
    if (status !== undefined) assert.equal(httpError.status, status);
    return;
  }
  assert.fail(`期望抛出 ${code}`);
}

/** 直接构造 NotificationService（临时 Store + 可控时钟/ID）。 */
function makeService(): {
  dir: string;
  store: Store;
  service: NotificationService;
  options: NotificationServiceOptions;
} {
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-ct5-notify-svc-"));
  roots.push(dir);
  const store = new Store(dir);
  closables.push(store);
  let clock = Date.parse("2026-03-01T00:00:00.000Z");
  let seq = 0;
  const options: NotificationServiceOptions = {
    store,
    now: () => {
      clock += 1000;
      return new Date(clock).toISOString();
    },
    newId: () => `nid-${String((seq += 1)).padStart(4, "0")}`,
  };
  const service = new NotificationService(options);
  return { dir, store, service, options };
}

function outboxRow(id: string, over: Partial<NotificationOutboxRow> = {}): NotificationOutboxRow {
  return {
    id,
    mission_id: null,
    kind: "custom.kind",
    target: "in_app",
    payload_json: "{}",
    idempotency_key: `idem-${id}`,
    status: "sent",
    attempts: 1,
    next_attempt_at: null,
    created_at: "2026-03-01T00:00:00.000Z",
    updated_at: "2026-03-01T00:00:00.000Z",
    sent_at: "2026-03-01T00:00:00.000Z",
    ...over,
  };
}

/** 合法使命契约（与 CT1/CT2 测试一致）。 */
function missionBody(title: string): Record<string, unknown> {
  return {
    title,
    purpose: "验证 CT5 通知钩子",
    objective: "使命事件触发软件内通知",
    deadline: null,
    review_interval: null,
    completion_policy: { on_target: "maintain", on_behind: "replan", on_deadline: "report" },
    decision_authority: "strict_supervision",
    behavior_tendency: "faithful_executor",
    resource_strategy: "lean",
  };
}

describe("CT5-BE-02 软件内通知服务与钩子", () => {
  it("1. notify：落库 sent / attempts=1 / sent_at 非空；同 idempotencyKey 幂等不重复", () => {
    const { store, service } = makeService();
    const first = service.notify({
      missionId: "m-1",
      kind: "decision.requested",
      payload: { decision_id: "d-1", title: "是否发布", kind: "approval" },
      idempotencyKey: "idem-1",
    });
    const parsed = notificationViewSchema.parse(first);
    assert.deepEqual(parsed, first);
    assert.equal(first.status, "sent");
    assert.equal(first.attempts, 1);
    assert.equal(first.sent_at, first.created_at);
    assert.equal(first.updated_at, first.created_at);
    assert.equal(first.mission_id, "m-1");
    assert.equal(first.target, "in_app");
    assert.deepEqual(first.payload, { decision_id: "d-1", title: "是否发布", kind: "approval" });

    const row = store.getNotificationOutboxByKey("idem-1");
    assert.equal(row?.id, first.id);
    assert.equal(row?.status, "sent");
    assert.equal(row?.attempts, 1);
    assert.equal(row?.next_attempt_at, null);
    assert.equal(row?.payload_json, JSON.stringify(first.payload));

    // 同 idempotencyKey 再次 notify：返回既有记录，不新增行。
    const again = service.notify({
      missionId: "m-other",
      kind: "other.kind",
      payload: { x: 1 },
      idempotencyKey: "idem-1",
    });
    assert.deepEqual(again, first);
    assert.equal(store.listNotificationOutbox().length, 1);

    // 未提供 idempotencyKey：自动生成 `kind:missionId|global:newId`，两次互不相同。
    const autoGlobal = service.notify({ kind: "budget.exhausted", payload: { reason: "x" } });
    const autoMission = service.notify({
      missionId: "m-1",
      kind: "budget.exhausted",
      payload: { reason: "y" },
    });
    assert.notEqual(autoGlobal.id, autoMission.id);
    assert.equal(autoGlobal.mission_id, null);
    assert.equal(autoMission.mission_id, "m-1");
    assert.equal(store.listNotificationOutbox().length, 3);
    const keys = store.listNotificationOutbox().map((item) => item.idempotency_key);
    assert.ok(keys.some((key) => key.startsWith("budget.exhausted:global:")));
    assert.ok(keys.some((key) => key.startsWith("budget.exhausted:m-1:")));
  });

  it("2. list：默认倒序 / limit / unread=1 / mission_id / unread_count；get 不存在 404", () => {
    const { service } = makeService();
    const a = service.notify({ missionId: "m-1", kind: "k1", payload: { n: 1 }, idempotencyKey: "k1" });
    const b = service.notify({ missionId: "m-2", kind: "k2", payload: { n: 2 }, idempotencyKey: "k2" });
    const c = service.notify({ missionId: "m-1", kind: "k3", payload: { n: 3 }, idempotencyKey: "k3" });
    const d = service.notify({ kind: "k4", payload: { n: 4 }, idempotencyKey: "k4" });

    const all = notificationListResponseSchema.parse(service.list(notificationListQuerySchema.parse({})));
    assert.deepEqual(
      all.notifications.map((n) => n.id),
      [d.id, c.id, b.id, a.id],
    );
    assert.equal(all.unread_count, 4);

    const limited = notificationListResponseSchema.parse(
      service.list(notificationListQuerySchema.parse({ limit: "2" })),
    );
    assert.deepEqual(
      limited.notifications.map((n) => n.id),
      [d.id, c.id],
    );
    assert.equal(limited.unread_count, 4);

    // 标记 b 已读后：unread_count 减一，unread=1/true 仅返未读，unread=0/false 返全部。
    service.markRead(b.id);
    const onlyUnread = notificationListResponseSchema.parse(
      service.list(notificationListQuerySchema.parse({ unread: "1" })),
    );
    assert.deepEqual(
      onlyUnread.notifications.map((n) => n.id),
      [d.id, c.id, a.id],
    );
    assert.equal(onlyUnread.unread_count, 3);
    const onlyUnreadTrue = notificationListResponseSchema.parse(
      service.list(notificationListQuerySchema.parse({ unread: "true" })),
    );
    assert.equal(onlyUnreadTrue.notifications.length, 3);
    const allAgain = notificationListResponseSchema.parse(
      service.list(notificationListQuerySchema.parse({ unread: "0" })),
    );
    assert.equal(allAgain.notifications.length, 4);
    const allFalse = notificationListResponseSchema.parse(
      service.list(notificationListQuerySchema.parse({ unread: "false" })),
    );
    assert.equal(allFalse.notifications.length, 4);

    const byMission = notificationListResponseSchema.parse(
      service.list(notificationListQuerySchema.parse({ mission_id: "m-1" })),
    );
    assert.deepEqual(
      byMission.notifications.map((n) => n.id),
      [c.id, a.id],
    );
    assert.equal(byMission.unread_count, 2);

    assert.deepEqual(service.get(a.id), a);
    expectHttpError(() => service.get("notify-missing"), ERROR_CODES.NOTIFICATION_NOT_FOUND, 404);
    expectHttpError(() => service.markRead("notify-missing"), ERROR_CODES.NOTIFICATION_NOT_FOUND, 404);
  });

  it("3. markRead 幂等；markAllRead 返回 updated 数并全部已读，unread_count 归零", () => {
    const { store, service } = makeService();
    const a = service.notify({ missionId: "m-1", kind: "k1", payload: {}, idempotencyKey: "mk1" });
    const b = service.notify({ missionId: "m-1", kind: "k2", payload: {}, idempotencyKey: "mk2" });
    const c = service.notify({ missionId: "m-2", kind: "k3", payload: {}, idempotencyKey: "mk3" });
    assert.equal(service.countUnread(), 3);

    const readA = service.markRead(a.id);
    assert.equal(readA.status, "read");
    assert.notEqual(readA.updated_at, a.updated_at);
    assert.equal(readA.created_at, a.created_at);
    assert.equal(readA.sent_at, a.sent_at);
    assert.equal(store.getNotificationOutbox(a.id)?.status, "read");

    // 已读幂等：再次 markRead 不改 updated_at、不重复更新。
    const readAgain = service.markRead(a.id);
    assert.deepEqual(readAgain, readA);
    assert.equal(store.getNotificationOutbox(a.id)?.updated_at, readA.updated_at);

    const all = service.markAllRead();
    assert.deepEqual(all, { updated: 2 });
    assert.ok(store.listNotificationOutbox().every((row) => row.status === "read"));
    assert.deepEqual(service.markAllRead(), { updated: 0 });
    assert.equal(service.countUnread(), 0);

    const listed = notificationListResponseSchema.parse(
      service.list(notificationListQuerySchema.parse({ unread: "1" })),
    );
    assert.equal(listed.notifications.length, 0);
    assert.equal(listed.unread_count, 0);
    // b/c 的 updated_at 均已推进。
    assert.notEqual(store.getNotificationOutbox(b.id)?.updated_at, b.updated_at);
    assert.notEqual(store.getNotificationOutbox(c.id)?.updated_at, c.updated_at);
  });

  it("4. HTTP 路由：无 token 401；GET 列表 200 schema；POST /:id/read 与 /read-all 200", async () => {
    const b = await boot();
    try {
      const noToken = await api(b, "GET", "/api/v1/notifications", { token: null });
      assert.equal(noToken.status, 401);
      assert.equal(errorCode(noToken.json), ERROR_CODES.AUTH_UNAUTHORIZED);

      const empty = await api(b, "GET", "/api/v1/notifications");
      assert.equal(empty.status, 200);
      assert.deepEqual(notificationListResponseSchema.parse(empty.json), {
        notifications: [],
        unread_count: 0,
      });

      const n1 = b.app.notifications.notify({
        missionId: "m-http-1",
        kind: "decision.requested",
        payload: { decision_id: "d-1", title: "t" },
        idempotencyKey: "http-1",
      });
      const n2 = b.app.notifications.notify({
        missionId: "m-http-2",
        kind: "mission.completed",
        payload: { title: "done" },
        idempotencyKey: "http-2",
      });

      const list = await api(b, "GET", "/api/v1/notifications");
      assert.equal(list.status, 200);
      const parsed = notificationListResponseSchema.parse(list.json);
      assert.equal(parsed.notifications.length, 2);
      assert.equal(parsed.unread_count, 2);
      assert.ok(parsed.notifications.some((n) => n.id === n1.id));

      const unread = await api(b, "GET", "/api/v1/notifications?unread=1");
      assert.equal(unread.status, 200);
      assert.equal(notificationListResponseSchema.parse(unread.json).notifications.length, 2);

      const filtered = await api(b, "GET", "/api/v1/notifications?mission_id=m-http-1&limit=1");
      assert.equal(filtered.status, 200);
      const filteredParsed = notificationListResponseSchema.parse(filtered.json);
      assert.deepEqual(
        filteredParsed.notifications.map((n) => n.id),
        [n1.id],
      );

      const read = await api(b, "POST", `/api/v1/notifications/${n1.id}/read`);
      assert.equal(read.status, 200);
      const readParsed = notificationReadResponseSchema.parse(read.json);
      assert.equal(readParsed.notification.id, n1.id);
      assert.equal(readParsed.notification.status, "read");
      assert.equal(readParsed.notification.attempts, 1);

      const unreadAfter = await api(b, "GET", "/api/v1/notifications?unread=true");
      assert.equal(notificationListResponseSchema.parse(unreadAfter.json).notifications.length, 1);

      const readAll = await api(b, "POST", "/api/v1/notifications/read-all");
      assert.equal(readAll.status, 200);
      assert.deepEqual(notificationReadAllResponseSchema.parse(readAll.json), { updated: 1 });

      const finalList = await api(b, "GET", "/api/v1/notifications");
      const finalParsed = notificationListResponseSchema.parse(finalList.json);
      assert.equal(finalParsed.unread_count, 0);
      assert.ok(finalParsed.notifications.every((n) => n.status === "read"));
      assert.ok(finalParsed.notifications.some((n) => n.id === n2.id));

      // 非法 query 400；不存在通知 404 NOTIFICATION_NOT_FOUND。
      const badQuery = await api(b, "GET", "/api/v1/notifications?limit=0");
      assert.equal(badQuery.status, 400);
      assert.equal(errorCode(badQuery.json), ERROR_CODES.VALIDATION_INVALID_REQUEST);
      const missing = await api(b, "POST", "/api/v1/notifications/no-such-notification/read");
      assert.equal(missing.status, 404);
      assert.equal(errorCode(missing.json), ERROR_CODES.NOTIFICATION_NOT_FOUND);
    } finally {
      await b.app.close();
    }
  });

  it("5. 事件钩子：decision.requested / budget.* / mission.completed 生成通知，event.id 幂等且不含记忆正文", async () => {
    const b = await boot();
    try {
      const created = await api(b, "POST", "/api/v1/missions", { body: missionBody("通知钩子使命") });
      assert.equal(created.status, 201, JSON.stringify(created.json));
      const missionId = created.json.mission.id as string;

      // 预先写入一条含 canary 标记的记忆正文：通知 payload 不应包含记忆正文。
      b.app.memory.upsertEntry(
        { kind: "owner" },
        {
          scope_id: "scope_user_default",
          type: "project",
          title: "通知测试记忆",
          summary: "摘要",
          body_md: "CANARY_MEMORY_BODY_CT5 不应出现在通知里",
          tags: ["ct5"],
          source_refs: [],
        },
      );

      const decisionRes = await api(b, "POST", `/api/v1/missions/${missionId}/decisions`, {
        body: { kind: "approval", title: "是否发布 v1" },
      });
      assert.equal(decisionRes.status, 201, JSON.stringify(decisionRes.json));
      const decision = decisionRes.json.decision;

      const unread1 = await api(b, "GET", "/api/v1/notifications?unread=1");
      assert.equal(unread1.status, 200);
      const list1 = notificationListResponseSchema.parse(unread1.json);
      assert.equal(list1.unread_count, 1);
      const nDecision = list1.notifications[0]!;
      assert.equal(nDecision.kind, "decision.requested");
      assert.equal(nDecision.mission_id, missionId);
      assert.equal(nDecision.status, "sent");
      assert.equal(nDecision.payload["decision_id"], decision.id);
      assert.equal(nDecision.payload["title"], "是否发布 v1");
      assert.equal(nDecision.payload["kind"], "approval");
      assert.deepEqual(Object.keys(nDecision.payload).sort(), ["decision_id", "kind", "title"]);
      assert.equal(JSON.stringify(list1).includes("CANARY_MEMORY_BODY_CT5"), false);

      // 同一 event id 幂等：按 mission-event:<event.id> 再次 notify 返回同一条，不新增。
      const eventsRes = await api(b, "GET", `/api/v1/missions/${missionId}/events?after_seq=0&limit=500`);
      assert.equal(eventsRes.status, 200);
      const decisionEvent = (eventsRes.json.events as Json[]).find(
        (event) => event.type === "decision.requested",
      );
      assert.ok(decisionEvent !== undefined);
      const dup = b.app.notifications.notify({
        missionId,
        kind: "decision.requested",
        payload: { decision_id: decision.id, title: "是否发布 v1", kind: "approval" },
        idempotencyKey: `mission-event:${decisionEvent.id as string}`,
      });
      assert.equal(dup.id, nDecision.id);
      assert.equal((await api(b, "GET", "/api/v1/notifications")).json.notifications.length, 1);

      // 第二个决策（新事件 id）→ 新增一条 decision.requested 通知。
      const decisionRes2 = await api(b, "POST", `/api/v1/missions/${missionId}/decisions`, {
        body: { kind: "approval", title: "第二个决策" },
      });
      assert.equal(decisionRes2.status, 201, JSON.stringify(decisionRes2.json));
      const list2 = notificationListResponseSchema.parse(
        (await api(b, "GET", "/api/v1/notifications")).json,
      );
      assert.equal(list2.notifications.length, 2);
      assert.equal(
        list2.notifications.filter((n) => n.kind === "decision.requested").length,
        2,
      );

      // 预算增额申请 → budget.increase_requested（另含预算决策的 decision.requested）。
      const incRes = await api(b, "POST", `/api/v1/missions/${missionId}/budget/increase`, {
        body: { amount_tokens: 500, reason: "周期预算不足" },
      });
      assert.equal(incRes.status, 201, JSON.stringify(incRes.json));
      const incDecision = incRes.json.decision;
      const afterInc = notificationListResponseSchema.parse(
        (await api(b, "GET", `/api/v1/notifications?mission_id=${missionId}&limit=200`)).json,
      );
      const nInc = afterInc.notifications.find((n) => n.kind === "budget.increase_requested");
      assert.ok(nInc !== undefined);
      assert.equal(nInc.payload["decision_id"], incDecision.id);
      assert.equal(nInc.payload["amount_tokens"], 500);
      assert.equal(nInc.payload["reason"], "周期预算不足");

      // 上游额度耗尽 → budget.exhausted。
      b.app.missionBudget.markUpstreamExhausted(missionId, { message: "上游配额耗尽" });
      const afterExhausted = notificationListResponseSchema.parse(
        (await api(b, "GET", `/api/v1/notifications?mission_id=${missionId}&limit=200`)).json,
      );
      const nExhausted = afterExhausted.notifications.find((n) => n.kind === "budget.exhausted");
      assert.ok(nExhausted !== undefined);
      assert.equal(nExhausted.payload["reason"], "upstream_quota");
      assert.equal(nExhausted.payload["message"], "上游配额耗尽");

      // 完成使命 → mission.completed。
      b.app.missions.completeMission(missionId, { reason: "验收完成" });
      const afterCompleted = notificationListResponseSchema.parse(
        (await api(b, "GET", `/api/v1/notifications?mission_id=${missionId}&limit=200`)).json,
      );
      const nCompleted = afterCompleted.notifications.find((n) => n.kind === "mission.completed");
      assert.ok(nCompleted !== undefined);
      assert.equal(nCompleted.payload["title"], "通知钩子使命");
      assert.equal(nCompleted.payload["reason"], "验收完成");

      // 全部通知均不含记忆正文 canary。
      assert.equal(JSON.stringify(afterCompleted).includes("CANARY_MEMORY_BODY_CT5"), false);
    } finally {
      await b.app.close();
    }
  });

  it("6. view：payload_json 损坏/非对象降级为 {}；pending 行计入未读", () => {
    const { store, service } = makeService();
    store.insertNotificationOutbox(outboxRow("bad-json", { payload_json: "{not-json" }));
    store.insertNotificationOutbox(outboxRow("bad-array", { payload_json: "[1,2]" }));
    store.insertNotificationOutbox(
      outboxRow("pending-row", {
        status: "pending",
        attempts: 0,
        sent_at: null,
        payload_json: JSON.stringify({ reason: "queued" }),
      }),
    );

    const badJson = service.get("bad-json");
    assert.deepEqual(badJson.payload, {});
    assert.equal(badJson.mission_id, null);
    assert.equal(badJson.target, "in_app");
    const badArray = service.get("bad-array");
    assert.deepEqual(badArray.payload, {});

    const pending = service.get("pending-row");
    assert.equal(pending.status, "pending");
    assert.equal(pending.attempts, 0);
    assert.equal(pending.sent_at, null);
    assert.deepEqual(pending.payload, { reason: "queued" });
    assert.equal(service.countUnread(), 3);

    const listed = notificationListResponseSchema.parse(
      service.list(notificationListQuerySchema.parse({})),
    );
    assert.equal(listed.unread_count, 3);
  });
});
