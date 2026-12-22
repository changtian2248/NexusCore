// CT5-BE-02：会话记忆设置（记忆库 v3）+ HTTP GET/PATCH + 注入/自动提取联动 + 重启持久化。
// HTTP 级用真实 createApp + 临时 dataDir；运行时注入用捕获适配器（不调用真实 harness）。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import {
  ADAPTER_PROTOCOL_VERSION,
  ERROR_CODES,
  sessionMemorySettingsResponseSchema,
  type AdapterEvent,
  type AdapterRun,
  type AdapterRunInput,
  type HarnessAdapter,
  type HarnessDescriptor,
} from "@nexuscore/contracts";
import { createApp, type AppHandle } from "../src/app.js";
import { MemoryService } from "../src/memory/service.js";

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

/** 捕获适配器：记录每次 run 的入参（含 memory_injection），供运行时注入联动断言。 */
class CapturingAdapter implements HarnessAdapter {
  readonly id = "capture";
  readonly protocol_version = ADAPTER_PROTOCOL_VERSION;
  readonly inputs: AdapterRunInput[] = [];

  async describe(): Promise<HarnessDescriptor> {
    return {
      id: "capture",
      name: "capture",
      description: "测试用捕获适配器",
      installed: true,
      version: "1.0.0",
      auth_state: "configured",
      availability: "ready",
      unavailable_reason: null,
      capabilities: {
        streaming: true,
        resume: true,
        cancel: true,
        models: false,
        slots: false,
        profiles: false,
        permission_modes: [],
        efforts: [],
      },
      models: [],
    };
  }

  run(input: AdapterRunInput): AdapterRun {
    this.inputs.push(input);
    const events = (async function* (): AsyncGenerator<AdapterEvent> {
      yield { type: "harness.session", data: { harness_session_id: "cap-ct5" } };
      yield {
        type: "item.text.delta",
        data: { item_id: `${input.turn_id}:text:0`, delta: "ok" },
      };
    })();
    return { events, cancel: async () => undefined };
  }
}

async function bootApp(
  options: { dataDir?: string; adapters?: HarnessAdapter[]; now?: () => string } = {},
): Promise<Booted> {
  const dir = options.dataDir ?? mkdtempSync(join(tmpdir(), "nexuscore-ct5-sms-"));
  if (options.dataDir === undefined) roots.push(dir);
  const now = options.now ?? (() => "2026-03-02T00:00:00.000Z");
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    options.adapters,
    {
      teams: { startWorker: false },
      missions: { startWorker: false },
      nxm: { memory: { now } },
      nxmAutomation: { startWorker: false, now },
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitTurn(app: AppHandle, turnId: string, timeoutMs = 5000): Promise<string> {
  const started = Date.now();
  for (;;) {
    const turn = app.store.getTurn(turnId);
    if (turn !== undefined && turn.status !== "running") return turn.status;
    if (Date.now() - started > timeoutMs) throw new Error(`等待轮次超时: ${turnId}`);
    await sleep(15);
  }
}

/** 直接构造 MemoryService（可控时钟 + 临时 dataDir）。 */
function openMemory(dataDir?: string): { dir: string; memory: MemoryService } {
  const dir = dataDir ?? mkdtempSync(join(tmpdir(), "nexuscore-ct5-sms-svc-"));
  if (dataDir === undefined) roots.push(dir);
  let clock = Date.parse("2026-03-02T00:00:00.000Z");
  const memory = new MemoryService({
    dataDir: dir,
    now: () => {
      clock += 1000;
      return new Date(clock).toISOString();
    },
  });
  closables.push(memory);
  return { dir, memory };
}

function migrationVersions(memory: MemoryService): number[] {
  return memory.store.db
    .prepare("SELECT version FROM memory_migrations ORDER BY version")
    .all()
    .map((row) => Number((row as { version: number }).version));
}

/** 足够长（≥80）且含价值关键词「记住：以后都这样」的用户消息。 */
const LONG_KEYWORD_TEXT =
  "记住：以后都这样。" +
  "请始终使用中文回答，并在每次修改完成后运行测试、类型检查与构建，确认没有回归后再交付。".repeat(2) +
  "这条长期偏好适用于本项目的所有后续协作、代码评审与文档输出，请不要忘记。";

const LONG_ASSISTANT_TEXT = "好的，我已记住这条长期偏好，并会在后续所有回复与代码修改中严格遵守。";

describe("CT5-BE-02 会话记忆设置（记忆库 v3）", () => {
  it("1. 缺省 default/true/epoch；patch 合并持久化并更新 updated_at；重建 MemoryService 仍在且 v3 幂等", () => {
    const { dir, memory } = openMemory();
    const initial = memory.getSessionMemorySettings("sess-1");
    assert.deepEqual(initial, {
      session_id: "sess-1",
      mode: "default",
      extract_enabled: true,
      private: false,
      updated_at: "1970-01-01T00:00:00.000Z",
    });
    assert.equal(memory.store.getSessionMemorySettings("sess-1"), undefined);
    assert.deepEqual(migrationVersions(memory), [1, 2, 3, 4, 5, 6, 7]);

    // patch mode → updated_at 推进，store 行落盘。
    const readOnly = memory.patchSessionMemorySettings("sess-1", { mode: "read_only" });
    assert.equal(readOnly.mode, "read_only");
    assert.equal(readOnly.extract_enabled, true);
    assert.notEqual(readOnly.updated_at, "1970-01-01T00:00:00.000Z");
    const row1 = memory.store.getSessionMemorySettings("sess-1");
    assert.equal(row1?.mode, "read_only");
    assert.equal(row1?.extract_enabled, 1);
    assert.equal(row1?.updated_at, readOnly.updated_at);

    // 仅 patch extract_enabled：mode 保留，updated_at 继续更新（ON CONFLICT DO UPDATE）。
    const noExtract = memory.patchSessionMemorySettings("sess-1", { extract_enabled: false });
    assert.equal(noExtract.mode, "read_only");
    assert.equal(noExtract.extract_enabled, false);
    assert.notEqual(noExtract.updated_at, readOnly.updated_at);
    const row2 = memory.store.getSessionMemorySettings("sess-1");
    assert.equal(row2?.mode, "read_only");
    assert.equal(row2?.extract_enabled, 0);
    assert.equal(row2?.updated_at, noExtract.updated_at);

    const disabled = memory.patchSessionMemorySettings("sess-1", { mode: "disabled" });
    assert.equal(disabled.mode, "disabled");
    assert.equal(disabled.extract_enabled, false);

    // 空 patch 不合法。
    assert.throws(() => memory.patchSessionMemorySettings("sess-1", {} as never));

    // store 级 upsert：重复 session_id 覆盖而不新增行。
    memory.store.upsertSessionMemorySettings({
      session_id: "sess-upsert",
      mode: "read_only",
      extract_enabled: 0,
      updated_at: "2026-03-02T01:00:00.000Z",
    });
    memory.store.upsertSessionMemorySettings({
      session_id: "sess-upsert",
      mode: "disabled",
      extract_enabled: 1,
      updated_at: "2026-03-02T02:00:00.000Z",
    });
    const upsertRow = memory.store.getSessionMemorySettings("sess-upsert");
    assert.equal(upsertRow?.mode, "disabled");
    assert.equal(upsertRow?.extract_enabled, 1);
    assert.equal(upsertRow?.updated_at, "2026-03-02T02:00:00.000Z");
    const count = memory.store.db
      .prepare("SELECT COUNT(*) AS total FROM session_memory_settings WHERE session_id = ?")
      .get("sess-upsert") as unknown as { total: number };
    assert.equal(Number(count.total), 1);

    // 关闭重建（同 dataDir）后仍在；v3 迁移不重复执行。
    memory.close();
    const reopened = openMemory(dir);
    assert.deepEqual(reopened.memory.getSessionMemorySettings("sess-1"), disabled);
    assert.deepEqual(migrationVersions(reopened.memory), [1, 2, 3, 4, 5, 6, 7]);
    reopened.memory.close();
    const reopenedAgain = openMemory(dir);
    assert.deepEqual(reopenedAgain.memory.getSessionMemorySettings("sess-1"), disabled);
    assert.deepEqual(migrationVersions(reopenedAgain.memory), [1, 2, 3, 4, 5, 6, 7]);
  });

  it("2. HTTP GET/PATCH：default → disabled → 400/404/401", async () => {
    const b = await bootApp();
    try {
      const created = await api(b, "POST", "/api/v1/sessions", {
        body: { harness: "mock", title: "会话记忆设置" },
      });
      assert.equal(created.status, 201, JSON.stringify(created.json));
      const sessionId = created.json.session.id as string;

      const noToken = await api(b, "GET", `/api/v1/sessions/${sessionId}/memory-settings`, {
        token: null,
      });
      assert.equal(noToken.status, 401);
      const noTokenPatch = await api(b, "PATCH", `/api/v1/sessions/${sessionId}/memory-settings`, {
        token: null,
        body: { mode: "disabled" },
      });
      assert.equal(noTokenPatch.status, 401);

      const initial = await api(b, "GET", `/api/v1/sessions/${sessionId}/memory-settings`);
      assert.equal(initial.status, 200, JSON.stringify(initial.json));
      const initialParsed = sessionMemorySettingsResponseSchema.parse(initial.json);
      assert.deepEqual(initialParsed.settings, {
        session_id: sessionId,
        mode: "default",
        extract_enabled: true,
      private: false,
        updated_at: "1970-01-01T00:00:00.000Z",
      });

      const patched = await api(b, "PATCH", `/api/v1/sessions/${sessionId}/memory-settings`, {
        body: { mode: "disabled" },
      });
      assert.equal(patched.status, 200, JSON.stringify(patched.json));
      const patchedParsed = sessionMemorySettingsResponseSchema.parse(patched.json);
      assert.equal(patchedParsed.settings.mode, "disabled");
      assert.equal(patchedParsed.settings.extract_enabled, true);
      assert.notEqual(patchedParsed.settings.updated_at, "1970-01-01T00:00:00.000Z");

      const reread = await api(b, "GET", `/api/v1/sessions/${sessionId}/memory-settings`);
      assert.equal(reread.status, 200);
      assert.deepEqual(
        sessionMemorySettingsResponseSchema.parse(reread.json).settings,
        patchedParsed.settings,
      );

      // 空对象 / 非法枚举 / 多余字段 → 400。
      for (const badBody of [{}, { mode: "bogus" }, { mode: "default", extra: 1 }, { extract_enabled: "yes" }]) {
        const bad = await api(b, "PATCH", `/api/v1/sessions/${sessionId}/memory-settings`, {
          body: badBody,
        });
        assert.equal(bad.status, 400, JSON.stringify(badBody));
        assert.equal(errorCode(bad.json), ERROR_CODES.VALIDATION_INVALID_REQUEST);
      }

      // 不存在 session → 404 SESSION_NOT_FOUND（GET 与 PATCH）。
      const missingGet = await api(b, "GET", "/api/v1/sessions/session_nope/memory-settings");
      assert.equal(missingGet.status, 404);
      assert.equal(errorCode(missingGet.json), ERROR_CODES.SESSION_NOT_FOUND);
      const missingPatch = await api(b, "PATCH", "/api/v1/sessions/session_nope/memory-settings", {
        body: { mode: "disabled" },
      });
      assert.equal(missingPatch.status, 404);
      assert.equal(errorCode(missingPatch.json), ERROR_CODES.SESSION_NOT_FOUND);
    } finally {
      await b.app.close();
    }
  });

  it("3. 注入联动：read_only / disabled / default 同时作用于 memory-injection 路由与运行时 provider", async () => {
    const capture = new CapturingAdapter();
    const b = await bootApp({ adapters: [capture] });
    try {
      // 写入一条用户作用域条目，确保索引文本非空。
      b.app.memory.upsertEntry(
        { kind: "owner" },
        {
          scope_id: "scope_user_default",
          type: "project",
          title: "注入联动条目",
          summary: "用于验证注入",
          body_md: "这是用于验证会话记忆设置注入联动的正文。",
          tags: ["ct5"],
          source_refs: [],
        },
      );
      const session = await b.app.runtime.createSession({ harness: "capture", title: "注入联动会话" });
      // 给会话授予用户作用域只读权限，便于验证注入索引文本随模式变化。
      b.app.memory.grantScope({ kind: "owner" }, "scope_user_default", {
        principal_kind: "session",
        principal_id: session.id,
        can_read: true,
        can_write: false,
        can_forget: false,
      });
      const injectionPath = `/api/v1/sessions/${session.id}/memory-injection`;

      // 未设置时：默认注入（既有行为）。
      const normal = await api(b, "GET", injectionPath);
      assert.equal(normal.status, 200);
      assert.equal(normal.json.memory_enabled, true);
      assert.equal(normal.json.read_only, false);

      // read_only：路由默认取会话设置；显式 ?mode=default 仍可覆盖。
      const setReadOnly = await api(b, "PATCH", `/api/v1/sessions/${session.id}/memory-settings`, {
        body: { mode: "read_only" },
      });
      assert.equal(setReadOnly.status, 200);
      const ro = await api(b, "GET", injectionPath);
      assert.equal(ro.status, 200, JSON.stringify(ro.json));
      assert.equal(ro.json.read_only, true);
      assert.equal(ro.json.memory_enabled, true);
      assert.ok((ro.json.degradation_labels as string[]).includes("read_only"));
      assert.ok((ro.json.instruction_template as string).includes("只读模式"));
      const override = await api(b, "GET", `${injectionPath}?mode=default`);
      assert.equal(override.status, 200);
      assert.equal(override.json.read_only, false);
      assert.equal((await api(b, "GET", `${injectionPath}?mode=bad`)).status, 400);

      const turn1 = await b.app.runtime.postMessage(session.id, "只读模式你好");
      assert.equal(await waitTurn(b.app, turn1.turn_id), "succeeded");
      const capturedRo = capture.inputs[capture.inputs.length - 1]!.memory_injection;
      assert.ok(capturedRo);
      assert.equal(capturedRo!.read_only, true);
      assert.equal(capturedRo!.memory_enabled, true);
      assert.ok(capturedRo!.degradation_labels.includes("read_only"));

      // disabled：不读取（空模板/空索引/无 scope）。
      await api(b, "PATCH", `/api/v1/sessions/${session.id}/memory-settings`, {
        body: { mode: "disabled" },
      });
      const off = await api(b, "GET", injectionPath);
      assert.equal(off.status, 200, JSON.stringify(off.json));
      assert.equal(off.json.memory_enabled, false);
      assert.equal(off.json.read_only, false);
      assert.ok((off.json.degradation_labels as string[]).includes("memory_disabled"));
      assert.deepEqual(off.json.scopes, []);
      assert.equal(off.json.index_text, "");
      assert.equal(off.json.instruction_template, "");

      const turn2 = await b.app.runtime.postMessage(session.id, "关闭模式你好");
      assert.equal(await waitTurn(b.app, turn2.turn_id), "succeeded");
      const capturedOff = capture.inputs[capture.inputs.length - 1]!.memory_injection;
      assert.ok(capturedOff);
      assert.equal(capturedOff!.memory_enabled, false);
      assert.ok(capturedOff!.degradation_labels.includes("memory_disabled"));
      assert.deepEqual(capturedOff!.scopes, []);
      assert.equal(capturedOff!.index_text, "");

      // 改回 default：恢复注入。
      await api(b, "PATCH", `/api/v1/sessions/${session.id}/memory-settings`, {
        body: { mode: "default" },
      });
      const back = await api(b, "GET", injectionPath);
      assert.equal(back.status, 200);
      assert.equal(back.json.memory_enabled, true);
      assert.equal(back.json.read_only, false);
      assert.ok(!(back.json.degradation_labels as string[]).includes("read_only"));
      assert.ok(!(back.json.degradation_labels as string[]).includes("memory_disabled"));
      assert.ok((back.json.index_text as string).includes("注入联动条目"));

      const turn3 = await b.app.runtime.postMessage(session.id, "默认模式你好");
      assert.equal(await waitTurn(b.app, turn3.turn_id), "succeeded");
      const capturedDefault = capture.inputs[capture.inputs.length - 1]!.memory_injection;
      assert.ok(capturedDefault);
      assert.equal(capturedDefault!.memory_enabled, true);
      assert.equal(capturedDefault!.read_only, false);
      assert.ok(!capturedDefault!.degradation_labels.includes("read_only"));
      assert.ok(!capturedDefault!.degradation_labels.includes("memory_disabled"));
    } finally {
      await b.app.close();
    }
  });

  it("4. 提取联动：extract_enabled=false 不入队；改回 true 后同 turn 可入队且幂等", async () => {
    const b = await bootApp();
    try {
      const session = await b.app.runtime.createSession({ harness: "mock", title: "提取联动会话" });
      const input = {
        sessionId: session.id,
        turnId: "turn-ct5-extract-1",
        userText: LONG_KEYWORD_TEXT,
        assistantText: LONG_ASSISTANT_TEXT,
        turnStatus: "succeeded",
      };

      const off = await api(b, "PATCH", `/api/v1/sessions/${session.id}/memory-settings`, {
        body: { extract_enabled: false },
      });
      assert.equal(off.status, 200, JSON.stringify(off.json));
      assert.equal(sessionMemorySettingsResponseSchema.parse(off.json).settings.extract_enabled, false);

      // 关闭自动提取：不产生 job（即使文本命中价值关键词）。
      assert.equal(b.app.memoryAutomation.enqueueExtractForTurn(input), null);
      assert.equal(b.app.memoryAutomation.listJobs({ kind: "extract" }).length, 0);

      // 改回 true：同一 turn 可入队，幂等键 extract:turn:<turnId>。
      const on = await api(b, "PATCH", `/api/v1/sessions/${session.id}/memory-settings`, {
        body: { extract_enabled: true },
      });
      assert.equal(on.status, 200);
      assert.equal(sessionMemorySettingsResponseSchema.parse(on.json).settings.extract_enabled, true);
      assert.equal(sessionMemorySettingsResponseSchema.parse(on.json).settings.mode, "default");

      const job = b.app.memoryAutomation.enqueueExtractForTurn(input);
      assert.ok(job !== null);
      assert.equal(job!.kind, "extract");
      assert.equal(job!.status, "pending");
      assert.equal(job!.scope_id, "scope_user_default");
      assert.equal(job!.idempotency_key, "extract:turn:turn-ct5-extract-1");
      assert.equal(b.app.memoryAutomation.listJobs({ kind: "extract" }).length, 1);
      const stored = b.app.memory.store.findMemoryJobByIdempotencyKey(
        "extract:turn:turn-ct5-extract-1",
      );
      assert.equal(stored?.id, job!.id);
      const storedPayload = JSON.parse(stored?.payload_json ?? "{}") as Record<string, unknown>;
      assert.equal(storedPayload["session_id"], session.id);

      // 同 turn 重复入队：返回同一 job，不重复。
      const again = b.app.memoryAutomation.enqueueExtractForTurn(input);
      assert.equal(again?.id, job!.id);
      assert.equal(b.app.memoryAutomation.listJobs({ kind: "extract" }).length, 1);

      // 再次关闭：新 turn 不入队，旧 job 仍在。
      await api(b, "PATCH", `/api/v1/sessions/${session.id}/memory-settings`, {
        body: { extract_enabled: false },
      });
      assert.equal(
        b.app.memoryAutomation.enqueueExtractForTurn({ ...input, turnId: "turn-ct5-extract-2" }),
        null,
      );
      assert.equal(b.app.memoryAutomation.listJobs({ kind: "extract" }).length, 1);
    } finally {
      await b.app.close();
    }
  });

  it("5. 重启持久化：关闭 app 后同 dataDir 新 createApp，设置与注入仍为 disabled", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nexuscore-ct5-sms-restart-"));
    roots.push(dir);
    const first = await bootApp({ dataDir: dir });
    let sessionId = "";
    let updatedAt = "";
    const created = await api(first, "POST", "/api/v1/sessions", {
      body: { harness: "mock", title: "重启持久化会话" },
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    sessionId = created.json.session.id as string;
    const patched = await api(first, "PATCH", `/api/v1/sessions/${sessionId}/memory-settings`, {
      body: { mode: "disabled", extract_enabled: false },
    });
    assert.equal(patched.status, 200, JSON.stringify(patched.json));
    const parsed = sessionMemorySettingsResponseSchema.parse(patched.json);
    assert.equal(parsed.settings.mode, "disabled");
    assert.equal(parsed.settings.extract_enabled, false);
    updatedAt = parsed.settings.updated_at;
    await first.app.close();

    const second = await bootApp({ dataDir: dir });
    try {
      const reread = await api(second, "GET", `/api/v1/sessions/${sessionId}/memory-settings`);
      assert.equal(reread.status, 200, JSON.stringify(reread.json));
      const settings = sessionMemorySettingsResponseSchema.parse(reread.json).settings;
      assert.equal(settings.session_id, sessionId);
      assert.equal(settings.mode, "disabled");
      assert.equal(settings.extract_enabled, false);
      assert.equal(settings.updated_at, updatedAt);

      const injection = await api(
        second,
        "GET",
        `/api/v1/sessions/${sessionId}/memory-injection`,
      );
      assert.equal(injection.status, 200);
      assert.equal(injection.json.memory_enabled, false);
      assert.ok((injection.json.degradation_labels as string[]).includes("memory_disabled"));
      assert.deepEqual(injection.json.scopes, []);

      // 自动提取仍被禁用（重启后生效）。
      assert.equal(
        second.app.memoryAutomation.enqueueExtractForTurn({
          sessionId,
          turnId: "turn-ct5-restart",
          userText: LONG_KEYWORD_TEXT,
          assistantText: LONG_ASSISTANT_TEXT,
          turnStatus: "succeeded",
        }),
        null,
      );
      assert.deepEqual(migrationVersions(second.app.memory), [1, 2, 3, 4, 5, 6, 7]);
    } finally {
      await second.app.close();
    }
  });

  it("6. v2→v3 升级：已有 v1/v2 库只补执行 v3，会话设置表可用且重开幂等", () => {
    const dir = mkdtempSync(join(tmpdir(), "nexuscore-ct5-sms-upgrade-"));
    roots.push(dir);
    const file = join(dir, "memory", "memory.sqlite3");
    mkdirSync(dirname(file), { recursive: true });
    const legacy = new DatabaseSync(file);
    legacy.exec(`
      CREATE TABLE memory_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      INSERT INTO memory_migrations (version, applied_at) VALUES (1, '2026-01-01T00:00:00.000Z');
      INSERT INTO memory_migrations (version, applied_at) VALUES (2, '2026-02-01T00:00:00.000Z');
      CREATE TABLE memory_scopes (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        owner TEXT NOT NULL,
        name TEXT NOT NULL,
        access_policy TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    legacy.close();

    const { memory } = openMemory(dir);
    assert.deepEqual(migrationVersions(memory), [1, 2, 3, 4, 5, 6, 7]);
    const appliedAt = memory.store.db
      .prepare("SELECT applied_at FROM memory_migrations WHERE version = 2")
      .get() as unknown as { applied_at: string };
    assert.equal(appliedAt.applied_at, "2026-02-01T00:00:00.000Z");
    assert.equal(memory.getSessionMemorySettings("sess-upgrade").mode, "default");
    const patched = memory.patchSessionMemorySettings("sess-upgrade", { extract_enabled: false });
    assert.equal(patched.extract_enabled, false);
    memory.close();

    const reopened = openMemory(dir);
    assert.deepEqual(migrationVersions(reopened.memory), [1, 2, 3, 4, 5, 6, 7]);
    assert.equal(reopened.memory.getSessionMemorySettings("sess-upgrade").extract_enabled, false);
  });
});
