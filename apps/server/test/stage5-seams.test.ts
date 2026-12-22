/**
 * 第五阶段三线合并的接缝回归。单线各自全绿证明不了它们碰到一起还对：
 * 审查沉淀撞上记忆墓碑、视图账本跟着备份换机、intake 会话被删、
 * 官方探测撞上 .cmd/JS 入口、英文请求拿到中文说明——全是合并时
 * 才出现的面。
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { createApp, type AppHandle } from "../src/app.js";
import { AuthService } from "../src/auth/service.js";
import { BackupCenter } from "../src/backup/service.js";
import { CredentialService } from "../src/credentials/service.js";
import { Store } from "../src/db.js";
import { runWithLocale } from "../src/locale.js";
import { tokenEstimateNote } from "../src/memory/content.js";
import { classifyLegacyBlock } from "../src/memory/legacy.js";
import { parseCcHahaProviders } from "../src/providers/cc-haha-import.js";
import { ProviderService } from "../src/providers/service.js";

const TOKEN = "test-token";
const roots: string[] = [];
const apps: AppHandle[] = [];
const stores: Store[] = [];
after(async () => {
  for (const app of apps) { try { await app.close(); } catch { /* 已关 */ } }
  for (const store of stores) { try { store.close(); } catch { /* 已关 */ } }
  for (const dir of roots) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* 占用就留给系统 */ } }
});

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

async function boot(): Promise<{ app: AppHandle; base: string; dir: string }> {
  const dir = scratch("nxc-stage5-seams-");
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    undefined,
    { teams: { startWorker: false }, missions: { startWorker: false }, nxmAutomation: { startWorker: false } },
  );
  apps.push(app);
  const address = app.server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("没绑上端口");
  return { app, base: `http://127.0.0.1:${address.port}`, dir };
}

async function api(b: { base: string }, method: string, path: string, body?: unknown): Promise<{ status: number; json: Json }> {
  const headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  const init: RequestInit = { method, headers };
  if (body !== undefined) init.body = JSON.stringify(body);
  const response = await fetch(`${b.base}${path}`, init);
  return { status: response.status, json: (await response.json()) as Json };
}

describe("使命 × 记忆：沉淀撞墓碑、intake 删除", () => {
  it("审查发现沉淀被墓碑挡下时处置不落库，用户确认后同一份处置能重交", async () => {
    const b = await boot();
    const created = await api(b, "POST", "/api/v1/missions", {
      title: "接缝使命", purpose: "验沉淀", objective: "墓碑确认", deadline: null, review_interval: null,
      completion_policy: { on_target: "maintain", on_behind: "replan", on_deadline: "report" },
      decision_authority: "strict_supervision", behavior_tendency: "faithful_executor", resource_strategy: "lean",
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const missionId = created.json.mission.id as string;
    const run = await api(b, "POST", `/api/v1/missions/${missionId}/fresh-eyes/run`, {
      harness_id: "mock", prepare_only: true, allow_downgrade: true,
    });
    assert.equal(run.status, 201, JSON.stringify(run.json));
    const runId = run.json.review_run.id as string;
    const report = await api(b, "POST", `/api/v1/missions/${missionId}/fresh-eyes/${runId}/report`, {
      summary: "审查结论",
      findings: [{ title: "发现一", category: "architecture", severity: "medium", observation: "观察一：需要改进", evidence: "证据一", suggestion: "建议一" }],
    });
    assert.equal(report.status, 200, JSON.stringify(report.json));
    const finding = b.app.store.listReviewFindings(runId)[0]!;
    const path = `/api/v1/missions/${missionId}/fresh-eyes/${runId}/findings/${finding.id}/disposition`;

    const first = await api(b, "POST", path, { disposition: "adopt", sediment_to_memory: true });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    const entry = first.json.memory_entry;
    assert.ok(entry?.id);
    // 用户真删了这条沉淀的记忆，再点沉淀：墓碑该挡，而且处置不许落库。
    b.app.memory.forget({ kind: "owner" }, entry.scope_id, entry.id, { reason: "不要了", mode: "delete" });
    const blocked = await api(b, "POST", path, { disposition: "reject", sediment_to_memory: true });
    assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
    assert.equal(blocked.json.error.details.tombstoned, true, "界面靠这个字段给确认入口");
    assert.equal(b.app.store.getReviewFinding(finding.id)?.disposition, "adopt", "被挡下时不许留半状态");

    const confirmed = await api(b, "POST", path, {
      disposition: "reject", sediment_to_memory: true, confirm_previously_forgotten: true,
    });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    assert.ok(confirmed.json.memory_entry?.id);
    assert.equal(b.app.store.getReviewFinding(finding.id)?.disposition, "reject");
  });

  it("删会话连带清没确认的 intake，lead 本人的拦截理由不说成内部会话", async () => {
    const b = await boot();
    const session = await api(b, "POST", "/api/v1/sessions", { harness: "mock", title: "谈契约" });
    assert.equal(session.status, 201, JSON.stringify(session.json));
    const sessionId = session.json.session.id as string;
    b.app.store.db.prepare(
      `INSERT INTO mission_intakes (id, session_id, status, vision, questions_json, created_at, updated_at)
       VALUES (?, ?, 'collecting', '一个愿景', '[]', 't1', 't1')`,
    ).run(`intake_${randomUUID()}`, sessionId);
    const deleted = await api(b, "DELETE", `/api/v1/sessions/${sessionId}`, {});
    assert.equal(deleted.status, 200, JSON.stringify(deleted.json));
    const left = b.app.store.db.prepare("SELECT COUNT(*) AS n FROM mission_intakes WHERE session_id = ?").get(sessionId) as { n: number };
    assert.equal(Number(left.n), 0, "契约讨论不许留孤儿行");

    const lead = await api(b, "POST", "/api/v1/sessions", { harness: "mock", title: "lead 本人" });
    const leadId = lead.json.session.id as string;
    b.app.store.db.prepare("UPDATE sessions SET mission_id = 'm1', kind = 'user_chat' WHERE id = ?").run(leadId);
    const blockers = b.app.store.sessionDeletionBlockers(leadId);
    assert.ok(blockers.some((x) => x.includes("lead 本人")), blockers.join(";"));
    assert.equal(blockers.some((x) => x.includes("内部会话")), false);
  });
});

describe("记忆视图 × 备份：路径现算、手改换机不丢", () => {
  it("账本路径指着别的文件时，forget 不删那个文件，手改照样看得见", async () => {
    const b = await boot();
    const scopeId = "scope_user_default";
    const { entry } = b.app.memory.upsertEntry({ kind: "owner" }, {
      scope_id: scopeId, type: "user", title: "接缝条目", summary: "摘要", body_md: "正文", tags: [], source_refs: [],
    });
    const view = join(b.dir, "memory", "views", scopeId, "topics", `${entry.id}.md`);
    assert.equal(existsSync(view), true);
    writeFileSync(view, `${readFileSync(view, "utf8")}\n手改的一句\n`);
    // 模拟换机恢复出来的账本：路径是源机器的，在这台机器上恰好指向
    // 一个真存在的文件。照账本删就会删掉不相干的东西。
    const victim = join(b.dir, "victim.txt");
    writeFileSync(victim, "别删我");
    b.app.memory.store.db.prepare("UPDATE memory_view_files SET path = ? WHERE entry_id = ?").run(victim, entry.id);

    const edits = b.app.memory.listViewEdits({ kind: "owner" }, scopeId);
    assert.equal(edits.length, 1, "路径现算，手改才看得见");
    assert.equal(edits[0]!.path, view);
    b.app.memory.forget({ kind: "owner" }, scopeId, entry.id, { reason: "删", mode: "delete" });
    assert.equal(existsSync(victim), true, "账本路径不许变成删除指令");
    assert.equal(existsSync(view), false);
  });

  it("整库备份带视图 Markdown，恢复到新目录手改还在，数据库本体不许混进来", async () => {
    const srcDir = scratch("nxc-stage5-backup-src-");
    const dstDir = scratch("nxc-stage5-backup-dst-");
    const viewRel = join("scope_user_default", "topics", "entry-1.md");
    mkdirSync(join(srcDir, "data", "memory", "views", "scope_user_default", "topics"), { recursive: true });
    writeFileSync(join(srcDir, "data", "memory", "views", viewRel), "# 标题\n\n## Body\n\n手改还没导入\n");

    const make = (base: string) => {
      const store = new Store(join(base, "data"));
      stores.push(store);
      const credentials = new CredentialService(store, join(base, "data"), { backend: "passphrase_vault" });
      credentials.initialize("test-vault-passphrase");
      return { store, center: new BackupCenter(store, { dataDir: join(base, "data"), homeDir: join(base, "home"), credentials }) };
    };
    const a = make(srcDir);
    const job = await a.center.createBackupJob({ scope: { mode: "all" }, preset: "custom", custom_categories: ["database"] });
    const wait = async (center: BackupCenter, id: string) => {
      const deadline = Date.now() + 60000;
      for (;;) {
        const current = center.getJob(id);
        if (["succeeded", "failed", "cancelled"].includes(current.status)) return current;
        if (Date.now() > deadline) throw new Error(`任务超时: ${current.status}`);
        await new Promise((r) => setTimeout(r, 25));
      }
    };
    assert.equal((await wait(a.center, job.id)).status, "succeeded");
    const id = job.backup_id as string;
    mkdirSync(join(dstDir, "data", "backups"), { recursive: true });
    for (const ext of [".zip", ".meta.json"]) {
      writeFileSync(join(dstDir, "data", "backups", `${id}${ext}`), readFileSync(join(srcDir, "data", "backups", `${id}${ext}`)));
    }
    const b = make(dstDir);
    const restoring = await b.center.createRestoreJob(id, {
      confirm: true, trust_signer_fingerprint: a.center.signing.ownFingerprint() as string,
    });
    const done = await wait(b.center, restoring.id);
    assert.equal(done.status, "succeeded", JSON.stringify(done));
    assert.equal(readFileSync(join(dstDir, "data", "memory", "views", viewRel), "utf8"), "# 标题\n\n## Body\n\n手改还没导入\n");
  });
});

describe("登录探测与英文文案", () => {
  it("官方探测的入口是 JS 文件时用 node 起，不直接 spawn", async () => {
    const dir = scratch("nxc-stage5-auth-");
    const store = new Store(dir);
    stores.push(store);
    const credentials = new CredentialService(store, dir, { backend: "passphrase_vault", env: {} });
    credentials.initialize("passphrase-123");
    const providers = new ProviderService(store, dir, credentials);
    const script = join(dir, "claude.cjs");
    writeFileSync(script, `console.log(JSON.stringify({ loggedIn: true }));\n`);
    const auth = new AuthService(store, providers, {
      env: { PATH: "", HOME: dir },
      // 探测到的入口原样给：.cjs 直接 spawn 在两个平台都起不来，
      // 和 Windows 的 .cmd 垫片是同一条路（launchSpecFor）。
      commandResolver: () => ({ command: script, args: ["auth", "status"] }),
    });
    const instance = providers.createInstance({ name: "claude", harness: "claude-code", provider_id: "official:claude-code" });
    const probe = await auth.probe(instance.id);
    assert.equal(probe.state, "logged_in", JSON.stringify(probe));
    assert.equal(probe.basis, "probe_command");
  });

  it("英文请求拿到的导入说明和估计说明没有汉字", () => {
    const dir = scratch("nxc-stage5-i18n-");
    const file = join(dir, "providers.json");
    writeFileSync(file, JSON.stringify({
      providers: [
        { id: "grok", name: "Grok", type: "oauth", baseUrl: "https://x.example" },
        { id: "relay", name: "Relay", protocol: "openai_chat", baseUrl: "https://relay.example/v1" },
        { id: "weird", name: "Weird", protocol: "carrier_pigeon", baseUrl: "https://y.example" },
      ],
    }));
    const en = runWithLocale("en", () => ({
      preview: parseCcHahaProviders(file).preview,
      missing: parseCcHahaProviders(join(dir, "nope.json")).preview,
      note: tokenEstimateNote("cc-haha"),
    }));
    const text = JSON.stringify(en);
    assert.equal(/[一-鿿]/.test(text), false, text);
    const zh = runWithLocale("zh-CN", () => parseCcHahaProviders(file).preview);
    assert.ok(/[一-鿿]/.test(JSON.stringify(zh.candidates.map((c) => c.notes))), "中文版照旧是中文");
  });
});

describe("主库 v15 老库升 v16", () => {
  it("真回退 v16 形状再升上去：旧使命还在，新表新列齐全，lead_mode 是 null 不编", () => {
    const dir = scratch("nxc-stage5-v16-");
    const store = new Store(dir);
    // 回退成 v15 的真形状（删 v16 的表和列、擦账），种下旧代码会写的数据。
    store.db.exec(`
      DROP TABLE mission_intakes;
      DROP TABLE mission_plan_applications;
      ALTER TABLE missions DROP COLUMN lead_mode;
      ALTER TABLE missions DROP COLUMN lead_config_json;
      ALTER TABLE missions DROP COLUMN workspace_path;
      ALTER TABLE team_tasks DROP COLUMN budget_tokens;
      ALTER TABLE feedback_items DROP COLUMN consumed_cycle_id;
      ALTER TABLE feedback_items DROP COLUMN consumed_at;
      ALTER TABLE agent_inheritances DROP COLUMN binding_json;
      INSERT INTO missions (id, owner_id, title, status, current_version, contract_json, lead_agent_id, team_id, next_wake_at, created_at, updated_at, archived_at)
        VALUES ('m-old','u1','旧使命','paused',1,'{"title":"旧使命"}',NULL,NULL,NULL,'2026-12-20','2026-12-20',NULL);
      DELETE FROM schema_migrations WHERE version = 16;
    `);
    store.close();
    const upgraded = new Store(dir);
    stores.push(upgraded);
    assert.equal((upgraded.db.prepare("SELECT MAX(version) v FROM schema_migrations").get() as { v: number }).v, 23);
    const mission = upgraded.db.prepare("SELECT title, status, lead_mode, lead_config_json FROM missions WHERE id='m-old'").get() as { title: string; status: string; lead_mode: string | null; lead_config_json: string | null };
    assert.equal(mission.title, "旧使命");
    assert.equal(mission.status, "paused");
    assert.equal(mission.lead_mode, null, "老使命没有 lead 身份就是 null，迁移不许替它编一个");
    assert.equal(mission.lead_config_json, null);
    for (const table of ["mission_intakes", "mission_plan_applications"]) {
      assert.ok(upgraded.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table), `${table} 该建出来`);
    }
    // 新表真能写，幂等账的主键真挡重复应用。
    upgraded.db.exec("INSERT INTO mission_plan_applications (cycle_id, kind, key, created_at) VALUES ('c1','task','k1','2026-12-21')");
    assert.throws(() => upgraded.db.exec("INSERT INTO mission_plan_applications (cycle_id, kind, key, created_at) VALUES ('c1','task','k1','2026-12-21')"));
  });
});

describe("旧记忆分类认两边分隔符", () => {
  it("Windows 反斜杠路径下的 AGENTS.md 也是规则文件", () => {
    const text = "所有提交必须先跑完整测试，禁止直接推 main，每次发布务必写变更记录。";
    assert.equal(classifyLegacyBlock("C:\\Users\\x\\proj\\AGENTS.md", text).kind, "rule");
    assert.equal(classifyLegacyBlock("/home/x/proj/AGENTS.md", text).kind, "rule");
    assert.equal(classifyLegacyBlock("C:\\Users\\x\\notes.md", text).kind, "unsure");
  });
});
