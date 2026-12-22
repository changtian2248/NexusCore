// cc-haha 团队往返真测（2026-12-20）挖出的两个 bug 的回归。
//
// 证据 docs/evidence/b45-team/cc-haha-b45-real.json：阿乙续接报
// SESSION_NOT_FOUND，每次失败都把 native id 覆写成 init 里那个从来
// 不存在的 ID，唤醒在 45 秒里重投 16 轮，讨论预算烧完消息还卡着。
// 这里的脚本化执行器照真机形态走：续接失败先发 harness.session 带
// 全新 ID，然后才抛分类好的错误。脚本化只验 NexusCore 这一侧的
// 收口，不冒充真 cc-haha 又跑通了——那要靠复跑真测脚本。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  ADAPTER_PROTOCOL_VERSION,
  ERROR_CODES,
  type AdapterEvent,
  type AdapterRun,
  type AdapterRunInput,
  type HarnessAdapter,
  type HarnessDescriptor,
  type HarnessErrorClass,
} from "@nexuscore/contracts";
import { backoffMsOf, classified, failureError, retryActionOf, runRetriesOf } from "../src/adapters/common/errors.js";
import { Store } from "../src/db.js";
import { AdapterRegistry } from "../src/registry.js";
import { SessionRuntime } from "../src/runtime.js";
import { TeamService } from "../src/teams/service.js";
import { TeamWorker, type TeamWorkerOptions } from "../src/teams/worker.js";

const roots: string[] = [];
const stores: Store[] = [];
after(() => {
  // 先关库再删目录：Windows 删不掉还开着的 SQLite 文件，rmSync 会直接抛。
  for (const store of stores) {
    try { store.close(); } catch { /* 个别用例自己关过了 */ }
  }
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

type Outcome =
  | { ok: true; native?: string; text?: string }
  | { ok: false; native?: string; cls: HarnessErrorClass; retryAfterMs?: number };

/** 按剧本逐轮演：先（可选）报 native id，再成功或抛分类错误。 */
class Scripted implements HarnessAdapter {
  readonly protocol_version = ADAPTER_PROTOCOL_VERSION;
  plan: (input: AdapterRunInput, run: number) => Outcome = () => ({ ok: true });
  runs: AdapterRunInput[] = [];
  constructor(readonly id = "scripted") {}
  async describe(): Promise<HarnessDescriptor> {
    return {
      id: this.id, name: this.id, description: "脚本化", installed: true, version: "1",
      auth_state: "configured", availability: "ready", unavailable_reason: null,
      capabilities: { streaming: true, resume: true, cancel: true, models: true, slots: false, profiles: false, permission_modes: [], efforts: [] },
      models: [],
    };
  }
  run(input: AdapterRunInput): AdapterRun {
    this.runs.push(input);
    const outcome = this.plan(input, this.runs.length);
    const events = (async function* (): AsyncGenerator<AdapterEvent> {
      if (outcome.native !== undefined) {
        yield { type: "harness.session", data: { harness_session_id: outcome.native } };
      }
      if (!outcome.ok) {
        throw failureError(
          classified(outcome.cls, "stderr_text", "probed", outcome.retryAfterMs ?? null),
          `脚本化失败 ${outcome.cls}`,
        );
      }
      yield { type: "item.text.delta", data: { item_id: `${input.turn_id}:t`, delta: outcome.text ?? "好" } };
      yield { type: "usage", data: { usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: null, cache_write_tokens: null, reasoning_tokens: null, total_tokens: 15, source: "provider", final: true } } };
    })();
    return { events, cancel: async () => undefined };
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function boot(worker: Partial<TeamWorkerOptions> = {}, retries: number | null = null) {
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-native-retry-"));
  roots.push(dir);
  const store = new Store(dir);
  stores.push(store);
  const registry = new AdapterRegistry();
  const adapter = new Scripted();
  registry.register(adapter);
  const runtime = new SessionRuntime(store, registry, {
    instanceRuns: {
      isBound: () => retries !== null,
      prepare: () =>
        retries === null
          ? null
          : {
              context: {
                instance_id: "inst-test", provider_id: "prov-test", provider_protocol: "anthropic",
                home_path: null, env: {}, model: null, config_files: [], notes: [], run_retries: retries,
              },
              dispose: () => undefined,
            },
    },
  });
  const service = new TeamService({ store, dataDir: dir, runtime });
  const teamWorker = new TeamWorker({
    store, dataDir: dir, runtime, service, backoffBaseMs: 0, runRetries: () => retries, ...worker,
  });
  return { dir, store, runtime, service, worker: teamWorker, adapter };
}

async function waitTurn(store: Store, turnId: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (store.getTurn(turnId)?.status !== "running") return;
    await sleep(10);
  }
  throw new Error("轮次没结束");
}

async function post(b: ReturnType<typeof boot>, sessionId: string, text: string) {
  const turn = await b.runtime.postMessage(sessionId, text);
  await waitTurn(b.store, turn.turn_id);
  return b.store.getTurn(turn.turn_id)!;
}

function warnings(store: Store, sessionId: string): string[] {
  return store
    .listEvents(0, 1000, sessionId)
    .filter((e) => e.type === "adapter.warning")
    .map((e) => (JSON.parse(e.data_json) as { code: string }).code);
}

async function makeTeam(b: ReturnType<typeof boot>) {
  const parent = await b.runtime.createSession({ harness: "scripted", title: "主会话" });
  const created = await b.service.createTeam({
    name: "暗号队",
    parent_session_id: parent.id,
    lead: { name: "lead", harness_id: "scripted" },
    members: [{ name: "阿甲", harness_id: "scripted" }, { name: "阿乙", harness_id: "scripted" }],
  });
  return { parent, team: created.team, lead: created.members[0]!, jia: created.members[1]!, yi: created.members[2]! };
}

/**
 * tick 到真没事干为止。收尾和重投不在同一个 tick 里（pending 快照
 * 是 tick 开头拍的），所以「没人 running」要连着成立几轮才算数，
 * 不然 pump 会在重试排好、还没投的那一刻提前收工。
 */
async function settle(b: ReturnType<typeof boot>, max = 60): Promise<void> {
  let quiet = 0;
  for (let i = 0; i < max; i += 1) {
    const before = (b.store.db.prepare("SELECT COUNT(*) c FROM turns").get() as { c: number }).c;
    await b.worker.tick();
    await sleep(15);
    const running = (b.store.db.prepare("SELECT COUNT(*) c FROM turns WHERE status='running'").get() as { c: number }).c;
    const after = (b.store.db.prepare("SELECT COUNT(*) c FROM turns").get() as { c: number }).c;
    quiet = running === 0 && after === before ? quiet + 1 : 0;
    if (quiet >= 3) return;
  }
}

describe("重试策略：断路器同一套分类", () => {
  it("瞬时失败重试，限流等窗口，要人动手和我们的 bug 停手", () => {
    const of = (cls: HarnessErrorClass) => retryActionOf({ code: classified(cls, "stderr_text").code, error_class: cls }).action;
    for (const cls of ["network", "killed", "timeout", "session_not_found", "unknown"] as const) assert.equal(of(cls), "retry", cls);
    for (const cls of ["rate_limited", "quota_exhausted"] as const) assert.equal(of(cls), "wait_reset", cls);
    for (const cls of ["not_logged_in", "auth_rejected", "auth_expired", "banned", "model_revoked", "not_installed", "bad_cwd", "runtime_broken", "usage_error", "protocol_error", "no_terminal_event"] as const) assert.equal(of(cls), "stop", cls);
    assert.equal(retryActionOf({ code: ERROR_CODES.HARNESS_CIRCUIT_OPEN }).action, "wait_reset");
    assert.equal(retryActionOf({ code: ERROR_CODES.BUDGET_EXCEEDED }).action, "stop");
    // 只有码时回查码表；认不出的码按旧行为当瞬时失败。
    assert.equal(retryActionOf({ code: ERROR_CODES.HARNESS_SESSION_NOT_FOUND }).error_class, "session_not_found");
    assert.equal(retryActionOf({ code: ERROR_CODES.TEAM_TIMEOUT }).action, "retry");
  });

  it("退避翻倍封顶，Retry-After 是下限；重试次数默认两次、0 是真不重试", () => {
    assert.equal(backoffMsOf(1, 5000, 300_000), 5000);
    assert.equal(backoffMsOf(2, 5000, 300_000), 10_000);
    assert.equal(backoffMsOf(3, 5000, 300_000), 20_000);
    assert.equal(backoffMsOf(20, 5000, 300_000), 300_000);
    assert.equal(backoffMsOf(1, 5000, 300_000, 90_000), 90_000);
    assert.equal(backoffMsOf(1, 0, 300_000, 90_000), 90_000);
    assert.equal(runRetriesOf(null), 2);
    assert.equal(runRetriesOf(undefined), 2);
    assert.equal(runRetriesOf(0), 0);
    assert.equal(runRetriesOf(99), 10);
  });
});

describe("原生会话：失败不许覆写，连败到上限才带交接新建", () => {
  it("续接失败报来的假 ID 不落库，旧 ID 留着，重试能真续上", async () => {
    const b = boot();
    let n = 0;
    b.adapter.plan = () => {
      n += 1;
      if (n === 1) return { ok: true, native: "native-real" };
      if (n === 2) return { ok: false, native: "native-ghost", cls: "session_not_found" };
      return { ok: true, native: "native-real" };
    };
    const session = await b.runtime.createSession({ harness: "scripted" });
    await post(b, session.id, "第一轮");
    assert.equal(b.store.getSession(session.id)!.harness_session_id, "native-real");

    const failed = await post(b, session.id, "第二轮");
    assert.equal(failed.status, "failed");
    // 会话和轮次都还指着旧 ID，交接也没排——还没到放弃的时候。
    assert.equal(b.store.getSession(session.id)!.harness_session_id, "native-real");
    assert.equal(failed.harness_session_id, "native-real");
    assert.equal(b.store.getSession(session.id)!.pending_handoff ?? null, null);
    assert.equal((b.store.db.prepare("SELECT COUNT(*) c FROM session_native_replacements").get() as { c: number }).c, 0);
    assert.ok(warnings(b.store, session.id).includes("NATIVE_SESSION_ID_DISCARDED"));
    assert.ok(warnings(b.store, session.id).includes("NATIVE_SESSION_RESUME_FAILED"));

    await post(b, session.id, "第三轮");
    assert.equal(b.adapter.runs[2]!.harness_session_id, "native-real", "重试续的是旧 ID");
    assert.equal(b.store.getSession(session.id)!.harness_session_id, "native-real");
  });

  it("别的失败同样不认中途报来的新 ID", async () => {
    const b = boot();
    let n = 0;
    b.adapter.plan = () => (++n === 1 ? { ok: true, native: "old" } : { ok: false, native: "ghost", cls: "network" });
    const session = await b.runtime.createSession({ harness: "scripted" });
    await post(b, session.id, "一");
    await post(b, session.id, "二");
    assert.equal(b.store.getSession(session.id)!.harness_session_id, "old");
    assert.ok(warnings(b.store, session.id).includes("NATIVE_SESSION_ID_DISCARDED"));
  });

  it("执行器悄悄新建而且真跑成了：新 ID 落库，降级落表，下一轮带交接", async () => {
    const b = boot();
    const seen: string[] = [];
    let n = 0;
    b.adapter.plan = (input) => {
      seen.push(input.text);
      n += 1;
      return { ok: true, native: n === 1 ? "old" : "new" };
    };
    const session = await b.runtime.createSession({ harness: "scripted" });
    await post(b, session.id, "一");
    await post(b, session.id, "二");
    assert.equal(b.store.getSession(session.id)!.harness_session_id, "new");
    assert.ok(warnings(b.store, session.id).includes("NATIVE_SESSION_REPLACED"));
    await post(b, session.id, "三");
    assert.match(seen[2]!, /原生续接失败/);
    assert.equal(b.store.getSession(session.id)!.pending_handoff ?? null, null, "成功了交接才算送到");
  });

  it("连败到上限：清 ID 不解锁，交接投给全新会话，失败了交接还在", async () => {
    const b = boot();
    const seen: Array<{ text: string; native: string | null }> = [];
    let n = 0;
    b.adapter.plan = (input) => {
      seen.push({ text: input.text, native: input.harness_session_id });
      n += 1;
      if (n === 1) return { ok: true, native: "old" };
      if (n <= 4) return { ok: false, native: `ghost-${n}`, cls: "session_not_found" };
      if (n === 5) return { ok: false, cls: "network" };
      return { ok: true, native: "fresh" };
    };
    const session = await b.runtime.createSession({ harness: "scripted" });
    await post(b, session.id, "一");
    await post(b, session.id, "二");
    await post(b, session.id, "三");
    assert.equal(b.store.getSession(session.id)!.harness_session_id, "old", "两次连败还没到上限");
    await post(b, session.id, "四");
    const degraded = b.store.getSession(session.id)!;
    assert.equal(degraded.harness_session_id, null);
    assert.equal(degraded.harness_locked, 1);
    assert.match(degraded.pending_handoff ?? "", /全新的原生会话/);
    assert.ok(warnings(b.store, session.id).includes("NATIVE_SESSION_LOST_HANDOFF"));
    const row = b.store.db.prepare("SELECT * FROM session_native_replacements").get() as Record<string, unknown>;
    assert.equal(row["previous_native_id"], "old");
    assert.equal(row["new_native_id"], null, "还没新建就不编 ID");

    await post(b, session.id, "五");
    assert.equal(seen[4]!.native, null, "这一轮不续接，全新建");
    assert.match(seen[4]!.text, /原生续接失败/);
    assert.notEqual(b.store.getSession(session.id)!.pending_handoff ?? null, null, "带着交接的轮次失败了，交接不能丢");
    await post(b, session.id, "六");
    assert.match(seen[5]!.text, /原生续接失败/);
    assert.equal(b.store.getSession(session.id)!.harness_session_id, "fresh");
    assert.equal(b.store.getSession(session.id)!.pending_handoff ?? null, null);
  });

  it("实例重试次数真消费：0 次就一次失败直接降级，5 次就多给机会", async () => {
    for (const [retries, failures] of [[0, 1], [5, 6]] as const) {
      const b = boot({}, retries);
      let n = 0;
      b.adapter.plan = () => (++n === 1 ? { ok: true, native: "old" } : { ok: false, native: `g${n}`, cls: "session_not_found" });
      const session = await b.runtime.createSession({ harness: "scripted" });
      await post(b, session.id, "一");
      for (let i = 0; i < failures - 1; i += 1) await post(b, session.id, "续");
      assert.equal(b.store.getSession(session.id)!.harness_session_id, "old", `retries=${retries} 还没到上限`);
      await post(b, session.id, "续");
      assert.equal(b.store.getSession(session.id)!.harness_session_id, null, `retries=${retries} 到上限降级`);
    }
  });

  it("中间有别的结局就断连败，不拿陈年失败凑数", async () => {
    const b = boot();
    let n = 0;
    b.adapter.plan = () => {
      n += 1;
      if (n === 1) return { ok: true, native: "old" };
      if (n === 3) return { ok: false, cls: "network" };
      return { ok: false, native: `g${n}`, cls: "session_not_found" };
    };
    const session = await b.runtime.createSession({ harness: "scripted" });
    for (let i = 0; i < 5; i += 1) await post(b, session.id, `第${i}轮`);
    assert.equal(b.store.getSession(session.id)!.harness_session_id, "old");
  });
});

describe("唤醒重试：退避、上限、分类", () => {
  it("真测剧本：续接一直失败，唤醒有界，降级后全新会话把消息真投到", async () => {
    const b = boot();
    const { team, jia, yi } = await makeTeam(b);
    // 阿乙先有一轮成功的原生会话。
    b.adapter.plan = (input) => ({ ok: true, native: `native-${input.session_id}` });
    await post(b, yi.session_id, "记下你的活");
    const oldNative = b.store.getSession(yi.session_id)!.harness_session_id;

    let yiRuns = 0;
    b.adapter.plan = (input) => {
      if (input.session_id !== yi.session_id) return { ok: true, native: `native-${input.session_id}` };
      yiRuns += 1;
      // 带旧 ID 续接就报不存在（还先报一个假 ID）；全新会话就成功。
      return input.harness_session_id === oldNative
        ? { ok: false, native: `ghost-${yiRuns}`, cls: "session_not_found" }
        : { ok: true, native: "yi-fresh", text: "暗号收到了" };
    };
    b.service.patchTeam(team.id, { discussion_turn_budget: 20 });
    b.service.sendMessage(team.id, { from_member_id: jia.id, kind: "dm", to_member_id: yi.id, body: "暗号原样给你：青柠暗号-TEST" });
    await settle(b);

    // 首发 + 两次重试续接失败，然后全新会话一轮成功。一共四轮，不是十六轮。
    assert.equal(yiRuns, 4);
    const delivery = b.store.listTeamDeliveries(team.id, { recipientMemberId: yi.id })[0]!;
    assert.equal(delivery.status, "delivered");
    assert.ok(delivery.acknowledged_at);
    assert.equal(b.store.getSession(yi.session_id)!.harness_session_id, "yi-fresh");
    const yiInputs = b.adapter.runs.filter((r) => r.session_id === yi.session_id);
    assert.match(yiInputs.at(-1)!.text, /原生续接失败/, "全新会话带着交接");
    assert.match(yiInputs.at(-1)!.text, /青柠暗号-TEST/, "原消息也真到了");
    assert.equal(b.store.getTeam(team.id)!.discussion_turns_used, 1, "失败的唤醒不烧讨论预算");
  });

  it("退避没到点不重投，到点才投；队首没到点后面的不抢跑", async () => {
    let now = Date.parse("2026-12-20T15:00:00.000Z");
    const b = boot({ backoffBaseMs: 5000, now: () => new Date(now).toISOString() });
    const { team, jia, yi } = await makeTeam(b);
    let runs = 0;
    b.adapter.plan = (input) => {
      if (input.session_id !== yi.session_id) return { ok: true };
      runs += 1;
      return runs < 3 ? { ok: false, cls: "network" } : { ok: true };
    };
    b.service.sendMessage(team.id, { from_member_id: jia.id, kind: "dm", to_member_id: yi.id, body: "第一条" });
    await b.worker.tick();
    await sleep(30);
    await b.worker.tick();
    assert.equal(runs, 1);
    let row = b.store.listTeamDeliveries(team.id, { recipientMemberId: yi.id })[0]!;
    assert.equal(row.wake_attempts, 1);
    assert.equal(Date.parse(row.next_attempt_at!) - now, 5000);

    // 没到点：tick 多少次都不投，后到的消息也不插队。
    b.service.sendMessage(team.id, { from_member_id: jia.id, kind: "dm", to_member_id: yi.id, body: "第二条" });
    for (let i = 0; i < 5; i += 1) await b.worker.tick();
    assert.equal(runs, 1);

    now += 5000;
    await b.worker.tick();
    await sleep(30);
    await b.worker.tick();
    assert.equal(runs, 2);
    row = b.store.listTeamDeliveries(team.id, { recipientMemberId: yi.id })[0]!;
    assert.equal(Date.parse(row.next_attempt_at!) - now, 10_000, "第二次退避翻倍");

    now += 10_000;
    await b.worker.tick();
    await sleep(30);
    await b.worker.tick();
    assert.equal(runs, 3);
    assert.ok(b.store.listTeamDeliveries(team.id, { recipientMemberId: yi.id }).every((d) => d.acknowledged_at));
  });

  it("瞬时失败重试到实例上限就停手：投递标 failed、喊 lead、消息不丢、能修回来", async () => {
    const b = boot({}, 1);
    const { team, lead, jia, yi } = await makeTeam(b);
    let runs = 0;
    let healthy = false;
    b.adapter.plan = (input) => {
      if (input.session_id !== yi.session_id) return { ok: true };
      runs += 1;
      return healthy ? { ok: true } : { ok: false, cls: "network" };
    };
    b.service.sendMessage(team.id, { from_member_id: jia.id, kind: "dm", to_member_id: yi.id, body: "别丢" });
    await settle(b);
    assert.equal(runs, 2, "首发加一次重试");
    const row = b.store.listTeamDeliveries(team.id, { recipientMemberId: yi.id })[0]!;
    assert.equal(row.status, "failed");
    assert.equal(row.wake_attempts, 2);
    assert.match(row.last_error_json ?? "", /network/);
    assert.equal(b.store.getTeamMember(yi.id)!.status, "idle", "瞬时失败用尽不把成员判死");
    const events = b.store.listTeamEvents(team.id, 0, 1000);
    assert.ok(events.some((e) => e.type === "delivery.failed"));
    assert.ok(
      b.store.listTeamMessages(team.id).some((m) => m.sender_kind === "system" && m.to_member_id === lead.id && m.body.includes("阿乙")),
      "lead 收到系统通知",
    );
    // 再 tick 也不投了。
    await settle(b);
    assert.equal(runs, 2);

    healthy = true;
    b.service.repairInbox(team.id, yi.id);
    await settle(b);
    assert.equal(runs, 3);
    assert.ok(b.store.getTeamDelivery(row.id)!.acknowledged_at);
  });

  it("要人动手的错误一次就停，成员标 failed 把人喊来", async () => {
    const b = boot({}, 5);
    const { team, jia, yi } = await makeTeam(b);
    let runs = 0;
    b.adapter.plan = (input) => (input.session_id === yi.session_id ? (runs += 1, { ok: false, cls: "auth_expired" }) : { ok: true });
    b.service.sendMessage(team.id, { from_member_id: jia.id, kind: "dm", to_member_id: yi.id, body: "在吗" });
    await settle(b);
    assert.equal(runs, 1, "登录过期重试一百次也一样");
    assert.equal(b.store.listTeamDeliveries(team.id, { recipientMemberId: yi.id })[0]!.status, "failed");
    assert.equal(b.store.getTeamMember(yi.id)!.status, "failed");
  });

  it("限流不吃重试次数，按 Retry-After 等", async () => {
    let now = Date.parse("2026-12-20T15:00:00.000Z");
    const b = boot({ backoffBaseMs: 5000, now: () => new Date(now).toISOString() }, 0);
    const { team, jia, yi } = await makeTeam(b);
    b.adapter.plan = (input) =>
      input.session_id === yi.session_id ? { ok: false, cls: "rate_limited", retryAfterMs: 90_000 } : { ok: true };
    b.service.sendMessage(team.id, { from_member_id: jia.id, kind: "dm", to_member_id: yi.id, body: "等窗口" });
    await b.worker.tick();
    await sleep(30);
    await b.worker.tick();
    const row = b.store.listTeamDeliveries(team.id, { recipientMemberId: yi.id })[0]!;
    assert.equal(row.status, "pending", "重试次数是 0 也不该把限流判死");
    assert.equal(row.wake_attempts, 0);
    assert.equal(Date.parse(row.next_attempt_at!) - now, 90_000);
    now += 1;
  });

  it("断路器冷却中不吃次数、不标死成员，排到冷却到点", async () => {
    const b = boot();
    const { team, jia, yi } = await makeTeam(b);
    // 先用一轮额度失败把这个 harness 的断路器打开。
    b.adapter.plan = () => ({ ok: false, cls: "quota_exhausted" });
    await post(b, yi.session_id, "先撞额度");
    let runs = 0;
    b.adapter.plan = () => ((runs += 1), { ok: true });
    b.service.sendMessage(team.id, { from_member_id: jia.id, kind: "dm", to_member_id: yi.id, body: "冷却后再说" });
    await b.worker.tick();
    await b.worker.tick();
    assert.equal(runs, 0, "冷却中压根不派");
    const row = b.store.listTeamDeliveries(team.id, { recipientMemberId: yi.id })[0]!;
    assert.equal(row.status, "pending");
    assert.equal(row.wake_attempts, 0);
    assert.ok(row.next_attempt_at && Date.parse(row.next_attempt_at) > Date.now());
    assert.equal(b.store.getTeamMember(yi.id)!.status, "idle");
  });

  it("任务这条路：续接连败降级后补一次 attempt，限流不判任务死刑", async () => {
    const b = boot();
    const { team, yi } = await makeTeam(b);
    b.adapter.plan = (input) => ({ ok: true, native: `native-${input.session_id}` });
    await post(b, yi.session_id, "先有原生会话");
    const oldNative = b.store.getSession(yi.session_id)!.harness_session_id;
    b.adapter.plan = (input) => {
      if (input.session_id !== yi.session_id) return { ok: true };
      return input.harness_session_id === oldNative
        ? { ok: false, native: "ghost", cls: "session_not_found" }
        : { ok: true, native: "fresh", text: "做完了" };
    };
    // attempt 上限正好等于续接连败上限：不补 attempt 的话交接投不出去。
    const task = b.service.createTask(team.id, { title: "问暗号", description: "x", assignee_member_id: yi.id, max_attempts: 3 });
    await settle(b, 40);
    assert.equal(b.store.getTeamTask(task.id)!.status, "succeeded");
    assert.equal(b.store.getTeamTask(task.id)!.max_attempts, 4);

    const c = boot();
    const t2 = await makeTeam(c);
    let runs = 0;
    c.adapter.plan = (input) => {
      if (input.session_id !== t2.yi.session_id) return { ok: true };
      runs += 1;
      return runs === 1 ? { ok: false, cls: "rate_limited" } : { ok: true, text: "窗口过了" };
    };
    const limited = c.service.createTask(t2.team.id, { title: "限流任务", description: "x", assignee_member_id: t2.yi.id, max_attempts: 3 });
    await settle(c, 40);
    assert.equal(c.store.getTeamTask(limited.id)!.status, "succeeded", "限流一次不该把任务判 failed");
  });

  it("交接只带它该看见的消息，别人之间的私信不串", async () => {
    const b = boot({}, 0);
    const { team, lead, jia, yi } = await makeTeam(b);
    b.adapter.plan = (input) => ({ ok: true, native: `native-${input.session_id}` });
    await post(b, yi.session_id, "先有原生会话");
    b.service.sendMessage(team.id, { from_member_id: lead.id, kind: "dm", to_member_id: jia.id, body: "暗号是 青柠暗号-SECRET，只告诉你" });
    b.service.sendMessage(team.id, { from_member_id: lead.id, kind: "broadcast", body: "大家开工" });
    b.adapter.plan = () => ({ ok: false, native: "ghost", cls: "session_not_found" });
    await post(b, yi.session_id, "续一下");
    const handoff = b.store.getSession(yi.session_id)!.pending_handoff ?? "";
    assert.ok(!handoff.includes("青柠暗号-SECRET"), "lead 给阿甲的私信不许进阿乙的交接");
    assert.match(handoff, /大家开工/);
  });

  it("崩在唤醒收尾之前：重启恢复把没确认的投递按轮次结局重排，不无声丢", async () => {
    const b = boot();
    const { team, jia, yi } = await makeTeam(b);
    b.adapter.plan = (input) => (input.session_id === yi.session_id ? { ok: false, cls: "network" } : { ok: true });
    b.service.sendMessage(team.id, { from_member_id: jia.id, kind: "dm", to_member_id: yi.id, body: "崩溃也别丢" });
    await b.worker.tick();
    await sleep(40);
    // 轮次已经失败、投递还 delivered 没确认，成员还 running：这就是
    // 崩溃窗口。不跑收尾，直接走启动恢复。
    const before = b.store.listTeamDeliveries(team.id, { recipientMemberId: yi.id })[0]!;
    assert.equal(before.status, "delivered");
    assert.equal(b.store.getTurn(before.delivered_turn_id!)!.status, "failed");
    b.worker.recover();
    const after = b.store.getTeamDelivery(before.id)!;
    assert.equal(after.status, "pending");
    assert.equal(after.wake_attempts, 1);
    assert.equal(b.store.getTeamMember(yi.id)!.status, "idle");
    b.adapter.plan = () => ({ ok: true });
    await settle(b);
    assert.ok(b.store.getTeamDelivery(before.id)!.acknowledged_at);
  });

  it("v13 真回退再升 v14：旧投递和交接行都在，账本列齐全", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nexuscore-v14-"));
    roots.push(dir);
    const store = new Store(dir);
    // 真回退 v14（交接表换回 NOT NULL 版），种下旧代码写的数据。
    store.db.exec(`
      ALTER TABLE team_deliveries DROP COLUMN wake_attempts;
      ALTER TABLE team_deliveries DROP COLUMN next_attempt_at;
      ALTER TABLE team_deliveries DROP COLUMN last_error_json;
      DROP TABLE session_native_replacements;
      CREATE TABLE session_native_replacements (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn_id TEXT,
        previous_native_id TEXT, new_native_id TEXT NOT NULL,
        handoff_text TEXT NOT NULL, created_at TEXT NOT NULL, delivered_at TEXT
      );
      INSERT INTO session_native_replacements VALUES ('r-old','s1',NULL,'old','new','旧交接','2026-12-20',NULL);
      INSERT INTO teams (id,name,parent_session_id,status,lead_member_id,max_messages,created_at,updated_at)
        VALUES ('t1','队','s-p','active',NULL,200,'2026-12-20','2026-12-20');
      INSERT INTO team_messages (id,client_message_id,team_id,from_member_id,kind,to_member_id,body,auto_reply,sender_kind,in_reply_to_message_id,created_at)
        VALUES ('m1',NULL,'t1','a','dm','b','别丢',0,'member',NULL,'2026-12-20');
      INSERT INTO team_deliveries (id,team_id,message_id,recipient_member_id,seq,status,delivered_at,delivered_turn_id,validation_error,file_rel,created_at)
        VALUES ('d1','t1','m1','b',1,'pending',NULL,NULL,NULL,'00000001-d1.json','2026-12-20');
      DELETE FROM schema_migrations WHERE version = 14;
    `);
    store.close();
    const upgraded = new Store(dir);
    assert.equal((upgraded.db.prepare("SELECT MAX(version) v FROM schema_migrations").get() as { v: number }).v, 23);
    const delivery = upgraded.getTeamDelivery("d1")!;
    assert.equal(delivery.status, "pending");
    assert.equal(delivery.wake_attempts, 0);
    assert.equal(delivery.next_attempt_at, null);
    assert.equal((upgraded.db.prepare("SELECT handoff_text FROM session_native_replacements WHERE id='r-old'").get() as { handoff_text: string }).handoff_text, "旧交接");
    // 还没新建的行现在存得下了。
    upgraded.db.exec("INSERT INTO session_native_replacements (id, session_id, previous_native_id, new_native_id, handoff_text, created_at) VALUES ('r1','s1','old',NULL,'交接','2026-12-20')");
    upgraded.close();
  });
});
