/**
 * 9.1：额度中心后端测试（来源标注 + 冷却挂起 + 到期自动解除暂停续跑 + 紧急停止冻结 + 隔离）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { quotaCenterSnapshotSchema } from "@nexuscore/contracts";
import { createApp } from "../src/app.js";

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "nxc-s91-quota-"));
}

async function createQuotaApp(dir: string, nowFn?: () => number) {
  const token = "owner-token-91";
  const app = await createApp(
    {
      ...process.env,
      NEXUSCORE_DATA_DIR: dir,
      NEXUSCORE_PORT: "0",
      NEXUSCORE_AUTH_TOKEN: token,
    },
    undefined,
    { missions: { startWorker: false } },
  );
  if (nowFn) {
    // 测试里直接替换为可控时钟，避免 sleep 等 5 小时
    const { QuotaCenterService } = await import("../src/budget/quota-center.js");
    const qc = new QuotaCenterService({
      store: app.store,
      providers: app.providers,
      breakers: app.runtime.breakers,
      emergencyStop: app.emergencyStop,
      resumeSessionQueue: (sid) => app.runtime.drainQueue(sid),
      now: nowFn,
    });
    return { app, qc, token, baseUrl: app.server.url, auth: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } };
  }
  return { app, qc: app.quotaCenter, token, baseUrl: app.server.url, auth: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } };
}

describe("9.1 额度中心后端", () => {
  it("区分 official / manual / estimated / unknown 四种窗口来源并正确算剩余", async () => {
    const dir = makeTempDir();
    const { app, baseUrl, auth } = await createQuotaApp(dir);
    try {
      // 1. 手填窗口（Plus 5 小时窗口）
      const mRes = await fetch(`${baseUrl}/api/v1/quota-center/windows`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          provider_id: "openai-codex",
          harness: "codex",
          label: "Codex Plus 5h",
          window_kind: "five_hours",
          unit: "percent",
          limit: 100,
          used: 85,
          source: "manual",
          source_detail: "青柠手填截图",
        }),
      });
      assert.equal(mRes.status, 201);
      const manual = ((await mRes.json()) as { window: { id: string; source: string; remaining: number } }).window;
      assert.equal(manual.source, "manual");
      assert.equal(manual.remaining, 15);

      // 2. 官方窗口
      const oRes = await fetch(`${baseUrl}/api/v1/quota-center/windows`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          provider_id: "minimax",
          harness: "mcode",
          window_kind: "day",
          unit: "tokens",
          limit: 1000000,
          used: 250000,
          source: "official",
        }),
      });
      assert.equal(oRes.status, 201);

      // 3. 只填总量不填已用（tokens）：自动按账本收据推算并标 estimated
      const nowIso = new Date().toISOString();
      app.store.db
        .prepare(
          `INSERT INTO usage_receipts
             (id, entry, lane, status, actor_kind, harness, provider_id, reserved_tokens, settled_tokens, total_source, usage_source, created_at, updated_at, settled_at)
           VALUES ('rcpt-91', 'chat', 'interactive', 'settled', 'user', 'hermes', 'prov-est', 100, 1234, 'provider', 'provider', ?, ?, ?)`,
        )
        .run(nowIso, nowIso, nowIso);
      const eRes = await fetch(`${baseUrl}/api/v1/quota-center/windows`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          provider_id: "prov-est",
          harness: "hermes",
          window_kind: "day",
          unit: "tokens",
          limit: 5000,
          source: "manual",
        }),
      });
      assert.equal(eRes.status, 201);
      const est = ((await eRes.json()) as { window: { source: string; used: number; remaining: number } }).window;
      assert.equal(est.source, "estimated");
      assert.equal(est.used, 1234);
      assert.equal(est.remaining, 3766);

      // 4. 既没总量也没已用：标 unknown，绝不编数
      const uRes = await fetch(`${baseUrl}/api/v1/quota-center/windows`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          provider_id: "antigravity",
          harness: "antigravity",
          window_kind: "five_hours",
          unit: "requests",
          source: "manual",
        }),
      });
      assert.equal(uRes.status, 201);
      const unk = ((await uRes.json()) as { window: { source: string; limit: number | null; used: number | null } }).window;
      assert.equal(unk.source, "unknown");
      assert.equal(unk.limit, null);
      assert.equal(unk.used, null);

      const snap = quotaCenterSnapshotSchema.parse(
        await (await fetch(`${baseUrl}/api/v1/quota-center`, { headers: auth })).json(),
      );
      assert.equal(snap.summary_by_source.official, 1);
      assert.equal(snap.summary_by_source.manual, 1);
      assert.equal(snap.summary_by_source.estimated, 1);
      assert.equal(snap.summary_by_source.unknown, 1);

      // 删除手填窗口
      assert.equal(
        (await fetch(`${baseUrl}/api/v1/quota-center/windows/${manual.id}`, {
          method: "DELETE",
          headers: { Authorization: auth.Authorization },
        })).status,
        200,
      );
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("冷却自动挂起排队任务，到期自动解除暂停并续跑，不碰备份恢复的 held，服从紧急停止", async () => {
    const dir = makeTempDir();
    let fakeNow = Date.parse("2026-12-21T19:38:00.000Z");
    const { app, qc, baseUrl, auth } = await createQuotaApp(dir, () => fakeNow);
    try {
      // 建一个 mock 会话并塞一条排队消息
      const sRes = await fetch(`${baseUrl}/api/v1/sessions`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ title: "codex-like", harness: "mock" }),
      });
      assert.equal(sRes.status, 201);
      const s1 = ((await sRes.json()) as { session: { id: string } }).session;

      // 另一条备份恢复留下的 held 记录，冷却到期不许自动放行它
      const s2Res = await fetch(`${baseUrl}/api/v1/sessions`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ title: "restored", harness: "mock" }),
      });
      const s2 = ((await s2Res.json()) as { session: { id: string } }).session;

      const ts = new Date(fakeNow).toISOString();
      app.store.db
        .prepare(
          "INSERT INTO session_queue (id, session_id, text, attachment_ids_json, position, status, last_error, created_at, updated_at) VALUES ('q-cd', ?, 'continue ember', '[]', 1, 'queued', NULL, ?, ?)",
        )
        .run(s1.id, ts, ts);
      app.store.db
        .prepare(
          "INSERT INTO session_queue (id, session_id, text, attachment_ids_json, position, status, last_error, created_at, updated_at) VALUES ('q-backup', ?, 'backup held', '[]', 1, 'held', 'restored_from_backup', ?, ?)",
        )
        .run(s2.id, ts, ts);

      // 登记一条即将到期的唤醒
      const wake = app.scheduling.wakes.create({
        owner_kind: "session",
        owner_id: s1.id,
        kind: "once",
        at: new Date(fakeNow + 60_000).toISOString(),
        prompt: "wake after cooldown",
        user_request: "冷却好了叫我",
      });

      // 进入 5 小时冷却（模拟 19:38 → 00:38）
      const cd = qc.enterCooldown({
        harness: "mock",
        source: "manual",
        reason: "Plus 5h cooldown",
        duration_seconds: 5 * 3600,
        auto_resume: true,
      });
      assert.equal(cd.state, "active");
      assert.equal(cd.remaining_seconds, 5 * 3600);
      assert.equal(cd.paused_items_count, 2); // q-cd + wake

      const qAfterHold = app.store.db.prepare("SELECT status, last_error FROM session_queue WHERE id = 'q-cd'").get() as {
        status: string;
        last_error: string;
      };
      assert.equal(qAfterHold.status, "held");
      assert.ok(qAfterHold.last_error.startsWith(`cooldown:${cd.id}:`));

      // 冷却中：提前 tick 不得解除
      fakeNow += 3600 * 1000;
      const midTick = await qc.tick();
      assert.equal(midTick.resumed_cooldowns, 0);
      const midSnap = qc.snapshot();
      assert.equal(midSnap.active_cooldown_count, 1);
      assert.equal(midSnap.cooldowns[0]!.remaining_seconds, 4 * 3600);

      // 冷却到期，但紧急停止已按下：必须保持冻结
      fakeNow += 4 * 3600 * 1000 + 1000;
      await app.emergencyStop.engage({ by: "owner", reason: "test freeze", cancelAll: () => app.runtime.cancelAll() });
      const frozenTick = await qc.tick();
      assert.equal(frozenTick.emergency_stop, true);
      assert.equal(frozenTick.resumed_cooldowns, 0);

      // 解除紧急停止后再次 tick：自动解除暂停、续跑排队消息、恢复唤醒，且不碰备份 held
      app.emergencyStop.release("owner");
      const resumed = await qc.tick();
      assert.equal(resumed.emergency_stop, false);
      assert.equal(resumed.resumed_cooldowns, 1);
      assert.equal(resumed.session_queue_resumed, 1);
      assert.equal(resumed.wakes_resumed, 1);
      assert.deepEqual(resumed.sessions_triggered, [s1.id]);

      // 等队列被 mock 跑完（轮询队列空或轮次完成）
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const left = app.store.db.prepare("SELECT COUNT(*) AS n FROM session_queue WHERE id = 'q-cd'").get() as { n: number };
        if (left.n === 0) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const leftAfter = app.store.db.prepare("SELECT COUNT(*) AS n FROM session_queue WHERE id = 'q-cd'").get() as { n: number };
      assert.equal(leftAfter.n, 0, "到期自动续跑后队列消息必须已被发出执行");

      const backupStillHeld = app.store.db.prepare("SELECT status FROM session_queue WHERE id = 'q-backup'").get() as { status: string };
      assert.equal(backupStillHeld.status, "held", "备份恢复产生的 held 不允许被冷却到期自动放行");

      const wakeRow = app.store.db.prepare("SELECT status FROM wake_schedules WHERE id = ?").get(wake.id) as { status: string };
      assert.equal(wakeRow.status, "active", "冷却暂停的唤醒应自动恢复 active");
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("手动提前解除冷却会立刻续跑排队项；真实定时器到点也能自动续跑", async () => {
    const dir = makeTempDir();
    const { app, baseUrl, auth } = await createQuotaApp(dir);
    try {
      const sRes = await fetch(`${baseUrl}/api/v1/sessions`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ title: "early-clear", harness: "mock" }),
      });
      const s1 = ((await sRes.json()) as { session: { id: string } }).session;
      const nowIso = new Date().toISOString();
      app.store.db
        .prepare(
          "INSERT INTO session_queue (id, session_id, text, attachment_ids_json, position, status, last_error, created_at, updated_at) VALUES ('q-early', ?, 'resume now', '[]', 1, 'queued', NULL, ?, ?)",
        )
        .run(s1.id, nowIso, nowIso);

      const cdRes = await fetch(`${baseUrl}/api/v1/quota-center/cooldowns`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ harness: "mock", duration_seconds: 3600, source: "manual", reason: "test early clear" }),
      });
      assert.equal(cdRes.status, 201);
      const cdId = ((await cdRes.json()) as { cooldown: { id: string } }).cooldown.id;

      const clearRes = await fetch(`${baseUrl}/api/v1/quota-center/cooldowns/${cdId}/clear`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({}),
      });
      assert.equal(clearRes.status, 200);
      const cleared = (await clearRes.json()) as { cooldown: { state: string }; released: { session_queue_resumed: number } };
      assert.equal(cleared.cooldown.state, "cleared");
      assert.equal(cleared.released.session_queue_resumed, 1);

      const left = app.store.db.prepare("SELECT COUNT(*) AS n FROM session_queue WHERE id = 'q-early'").get() as { n: number };
      assert.equal(left.n, 0);

      // 真实定时器路径：启动 50ms tick，登记 1 秒冷却，完全不手动调 tick，等它自己解封续跑
      app.store.db
        .prepare(
          "INSERT INTO session_queue (id, session_id, text, attachment_ids_json, position, status, last_error, created_at, updated_at) VALUES ('q-timer', ?, 'auto timer resume', '[]', 1, 'queued', NULL, ?, ?)",
        )
        .run(s1.id, nowIso, nowIso);
      const timerCdRes = await fetch(`${baseUrl}/api/v1/quota-center/cooldowns`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ harness: "mock", duration_seconds: 1, source: "estimated", reason: "real timer test" }),
      });
      assert.equal(timerCdRes.status, 201);
      const timerCdId = ((await timerCdRes.json()) as { cooldown: { id: string } }).cooldown.id;
      app.quotaCenter.start(50);
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const leftTimer = app.store.db.prepare("SELECT COUNT(*) AS n FROM session_queue WHERE id = 'q-timer'").get() as { n: number };
        const row = app.store.db.prepare("SELECT state FROM quota_cooldowns WHERE id = ?").get(timerCdId) as { state: string };
        if (leftTimer.n === 0 && row.state === "resumed") break;
        await new Promise((r) => setTimeout(r, 40));
      }
      const leftTimer = app.store.db.prepare("SELECT COUNT(*) AS n FROM session_queue WHERE id = 'q-timer'").get() as { n: number };
      const timerRow = app.store.db.prepare("SELECT state FROM quota_cooldowns WHERE id = ?").get(timerCdId) as { state: string };
      assert.equal(timerRow.state, "resumed", "真实定时器到期必须自动标 resumed");
      assert.equal(leftTimer.n, 0, "真实定时器到期必须自动发出排队消息");
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
