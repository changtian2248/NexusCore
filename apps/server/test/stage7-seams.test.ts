/**
 * 第七阶段接缝回归：线一（项目/输入/交接/产物）、线三（可靠性/策略/诊断）、
 * 线二（工作台/预飞/团队摘要）碰到一起的地方，每处各自全绿也挡不住交叉口
 * 漏水。这里全部走产品正门 HTTP 和真 SQLite / 备份函数，脚本假适配器只
 * 顶替模型，不冒充真实执行器端到端。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  ADAPTER_PROTOCOL_VERSION,
  ERROR_CODES,
  NxcError,
  type AdapterEvent,
  type AdapterRunInput,
  type HarnessAdapter,
} from "@nexuscore/contracts";
import { restoreDatabase, snapshotDatabase } from "../src/backup/database.js";
import { api, boot, errorCode, sessionOf, type TestApp } from "./support.js";

function scripted(id = "mock"): HarnessAdapter {
  return {
    id,
    protocol_version: ADAPTER_PROTOCOL_VERSION,
    async describe() {
      return {
        id, name: id, description: "脚本假适配器，只验接缝", installed: true,
        version: "1", auth_state: "configured" as const, kind: "real" as const,
        install_state: "configured" as const, availability: "ready" as const, unavailable_reason: null,
        capabilities: { streaming: true, resume: true, cancel: true, models: true, slots: false, profiles: false, permission_modes: ["default"], efforts: [] },
        models: [{ id: `${id}-m`, label: `${id} model`, is_default: true }],
      };
    },
    run(input: AdapterRunInput) {
      const controller = new AbortController();
      input.signal.addEventListener("abort", () => controller.abort(), { once: true });
      const produce = async function* (): AsyncGenerator<AdapterEvent> {
        const wait = /\[wait:(\d+)\]/.exec(input.text);
        if (wait) {
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, Number(wait[1]));
            controller.signal.addEventListener("abort", () => { clearTimeout(t); reject(Object.assign(new Error("aborted"), { name: "AbortError" })); }, { once: true });
          });
        }
        if (input.text.includes("[fail]")) {
          throw new NxcError(ERROR_CODES.HARNESS_EXEC_FAILED, "scripted failure", null);
        }
        yield { type: "item.text.delta", data: { item_id: `${input.turn_id}:t`, delta: `回：${input.text}` } };
        yield { type: "usage", data: { usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, total_tokens: 120, source: "provider", final: true } } };
      };
      return { events: produce(), cancel: async () => { controller.abort(); } };
    },
  };
}

describe("第七阶段跨线接缝", () => {
  let app: TestApp;
  let tmp: string;

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), "nc-stage7-seams-"));
    app = await boot([scripted("mock"), scripted("other")]);
  });
  after(async () => {
    await app.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  async function waitIdle(id: string): Promise<void> {
    for (let i = 0; i < 120; i += 1) {
      const s = sessionOf((await api(app, "GET", `/api/v1/sessions/${id}`)).json);
      if (s.status === "idle") return;
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error("session stayed busy");
  }

  it("队列顺序：failed 队首不许被跳过；备份恢复标 held，自动不发、显式续发才发，诊断只露 id 不露正文", async () => {
    const s = sessionOf((await api(app, "POST", "/api/v1/sessions", { body: { harness: "mock", title: "队列接缝" } })).json);
    const q1 = ((await api(app, "POST", `/api/v1/sessions/${s.id}/queue`, { body: { text: "第一条失败正文" } })).json as { queue_item: { id: string } }).queue_item;
    const q2 = ((await api(app, "POST", `/api/v1/sessions/${s.id}/queue`, { body: { text: "第二条秘密正文不要进诊断" } })).json as { queue_item: { id: string } }).queue_item;
    // 把队首模拟成 failed，显式 drain 不许跳过 q1 去发 q2。
    app.store.db.prepare("UPDATE session_queue SET status='failed', last_error='boom' WHERE id=?").run(q1.id);
    const blocked = (await api(app, "POST", `/api/v1/sessions/${s.id}/queue-drain`, { body: {} })).json as { sent: string | null; reason?: string };
    assert.equal(blocked.sent, null);
    assert.equal(blocked.reason, "failed_head");
    const itemsAfterBlocked = ((await api(app, "GET", `/api/v1/sessions/${s.id}/queue`)).json as { items: { id: string; status: string }[] }).items;
    assert.equal(itemsAfterBlocked.find((x) => x.id === q2.id)?.status, "queued");

    // 诊断面看到卡住队列行，但不带排队消息正文。
    const diag = (await api(app, "GET", "/api/v1/diagnostics")).json as { session_queue: { id: string; status: string }[] };
    assert.ok(diag.session_queue.some((r) => r.id === q1.id && r.status === "failed"));
    assert.ok(!JSON.stringify(diag.session_queue).includes("第一条失败正文"));
    assert.ok(!JSON.stringify(diag.session_queue).includes("第二条秘密正文"));

    // 清掉失败队首，做整库快照再恢复：剩余 queued 必须变 held，自动 drain 不发，显式 queue-drain 放开并发送。
    // 同时验 search_fts 派生索引在 replace 恢复时被清空，不留旧会话残影。
    app.store.db.prepare("INSERT INTO search_fts (session_id, turn_id, kind, title, body) VALUES (?,?,?,?,?)")
      .run("stale-session-id", "stale-turn-id", "user_chat", "旧标题", "已不在快照里的幽灵词 GHOST-FTS-771");
    await api(app, "DELETE", `/api/v1/sessions/${s.id}/queue/${q1.id}`);
    const dump = snapshotDatabase(app.store.db, "nexuscore-database");
    const report = restoreDatabase(app.store.db, dump, "replace");
    assert.ok(report.held_queue_items >= 1);
    const staleFts = app.store.db.prepare("SELECT COUNT(*) AS n FROM search_fts WHERE turn_id = ?").get("stale-turn-id") as { n: number };
    assert.equal(Number(staleFts.n), 0, "replace 恢复后派生全文索引必须清掉旧残影");
    const afterRestore = ((await api(app, "GET", `/api/v1/sessions/${s.id}/queue`)).json as { items: { id: string; status: string }[] }).items;
    assert.equal(afterRestore.find((x) => x.id === q2.id)?.status, "held");

    const auto = await app.runtime.drainQueue(s.id);
    assert.equal(auto.sent, null);
    assert.equal(auto.reason, "held");

    const manual = (await api(app, "POST", `/api/v1/sessions/${s.id}/queue-drain`, { body: {} })).json as { sent: string | null; items: { id: string }[] };
    assert.ok(manual.sent, "显式 queue-drain 应发出队首并返回 turn_id");
    assert.ok(!manual.items.some((x) => x.id === q2.id), "q2 已出队发送");
    await waitIdle(s.id);
  });

  it("私有会话隐私接缝：交接表和 turn_attachments 不漏进备份；删会话连带清 session_handoffs", async () => {
    const priv = sessionOf((await api(app, "POST", "/api/v1/sessions", { body: { harness: "mock", title: "私有源" } })).json);
    await api(app, "POST", `/api/v1/sessions/${priv.id}/messages`, { body: { text: "高度机密约束 XYZ-PRIVATE-991" } });
    await waitIdle(priv.id);
    const att = ((await api(app, "POST", `/api/v1/sessions/${priv.id}/attachments`, { body: { name: "p.txt", text: "私有附件内容" } })).json as { attachment: { id: string } }).attachment;
    const privTurn = app.store.db.prepare("SELECT id FROM turns WHERE session_id = ? LIMIT 1").get(priv.id) as { id: string };
    app.store.db.prepare("INSERT OR IGNORE INTO turn_attachments (turn_id, attachment_id, delivery) VALUES (?,?,?)").run(privTurn.id, att.id, "inline");
    const handed = (await api(app, "POST", `/api/v1/sessions/${priv.id}/handoff`, { body: { harness: "other", note: "交接隐私" } })).json as { handoff_id: string; session: { id: string } };

    const dump = snapshotDatabase(app.store.db, "nexuscore-database", { excludedSessionIds: new Set([priv.id]) });
    const handoffRows = dump.tables["session_handoffs"]?.rows ?? [];
    assert.ok(!handoffRows.some((r) => String(r["id"]) === handed.handoff_id), "私有会话的交接信封不许进备份");
    assert.ok(!JSON.stringify(handoffRows).includes("XYZ-PRIVATE-991"));
    const turnAttRows = dump.tables["turn_attachments"]?.rows ?? [];
    assert.ok(!turnAttRows.some((r) => String(r["attachment_id"]) === att.id), "私有会话的 turn_attachments 不许进备份");

    // 删掉源会话后，包含其对话原话的交接记录也跟着删除。
    const del = await api(app, "DELETE", `/api/v1/sessions/${priv.id}`, { body: {} });
    assert.equal(del.status, 200);
    const left = app.store.db.prepare("SELECT COUNT(*) AS n FROM session_handoffs WHERE id = ?").get(handed.handoff_id) as { n: number };
    assert.equal(Number(left.n), 0);
  });

  it("预飞估算附件（文本内联+图片固定额度）并拒跨会话附件；账本空键给空串；团队列表带 member_count", async () => {
    const s1 = sessionOf((await api(app, "POST", "/api/v1/sessions", { body: { harness: "mock", title: "预飞一" } })).json);
    const s2 = sessionOf((await api(app, "POST", "/api/v1/sessions", { body: { harness: "mock", title: "预飞二" } })).json);
    const textAtt = ((await api(app, "POST", `/api/v1/sessions/${s1.id}/attachments`, { body: { name: "note.txt", text: "hello world ".repeat(100) } })).json as { attachment: { id: string } }).attachment;
    // 最小合法 1x1 PNG
    const pngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const imgAtt = ((await api(app, "POST", `/api/v1/sessions/${s1.id}/attachments`, { body: { name: "dot.png", base64: pngB64 } })).json as { attachment: { id: string } }).attachment;

    const pre = (await api(app, "POST", `/api/v1/sessions/${s1.id}/preflight`, {
      body: { draft: "看看", attachment_ids: [textAtt.id, imgAtt.id] },
    })).json as { components: { attachments_estimate: number }; attachments: { id: string; basis: string }[]; attachment_note?: string };
    assert.ok(pre.components.attachments_estimate >= 1600);
    assert.ok(pre.attachments.some((a) => a.id === textAtt.id && a.basis === "inline_text_body"));
    assert.ok(pre.attachments.some((a) => a.id === imgAtt.id && a.basis === "fixed_image_allowance"));
    assert.ok(typeof pre.attachment_note === "string" && pre.attachment_note.length > 0);

    const cross = await api(app, "POST", `/api/v1/sessions/${s2.id}/preflight`, {
      body: { draft: "偷看", attachment_ids: [textAtt.id] },
    });
    assert.equal(cross.status, 400);

    // 账本聚合空键给 ""，不再写死 "(未知)"。
    const now = new Date().toISOString();
    app.store.db.prepare(
      `INSERT INTO usage_receipts (
        id, entry, lane, status, session_id, actor_kind, harness, provider_id, model_actual,
        reserved_tokens, input_tokens, output_tokens, total_tokens, settled_tokens, usage_source, created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run("rcpt-null-harness", "interactive", "interactive", "settled", s1.id, "owner", null, null, null, 15, 10, 5, 15, 15, "provider", now, now);
    const dash = (await api(app, "GET", "/api/v1/budget/dashboard?days=30")).json as { by_harness: { key: string }[] };
    assert.ok(dash.by_harness.some((r) => r.key === ""));
    assert.ok(!dash.by_harness.some((r) => r.key === "(未知)"));

    // 团队列表摘要带真实 member_count。
    const createdTeamRes = await api(app, "POST", "/api/v1/teams", {
      body: {
        parent_session_id: s1.id,
        name: "人数队",
        lead: { name: "lead", harness_id: "mock" },
        members: [{ name: "阿甲", harness_id: "mock" }, { name: "阿乙", harness_id: "mock" }],
      },
    });
    assert.equal(createdTeamRes.status, 201);
    const createdTeam = createdTeamRes.json as { team: { id: string } };
    const list = (await api(app, "GET", "/api/v1/teams")).json as { teams: { id: string; member_count?: number }[] };
    const hit = list.teams.find((t) => t.id === createdTeam.team.id);
    assert.ok(hit);
    assert.equal(hit.member_count, 3);
  });

  it("C2 执行策略扩面：project_register / attachment_upload / data_export / data_cleanup 过同一扇闸", async () => {
    const projDir = join(tmp, "gated-proj");
    writeFileSync(join(tmp, "a.txt"), "data");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(projDir, { recursive: true });
    const s = sessionOf((await api(app, "POST", "/api/v1/sessions", { body: { harness: "mock", title: "策略接缝" } })).json);

    await api(app, "PUT", "/api/v1/security/execution-policy", {
      body: { actions: { project_register: "confirm", attachment_upload: "confirm", data_export: "confirm", data_cleanup: "deny" } },
    });
    assert.equal(errorCode((await api(app, "POST", "/api/v1/projects", { body: { path: projDir } })).json), ERROR_CODES.POLICY_APPROVAL_REQUIRED);
    assert.equal((await api(app, "POST", "/api/v1/projects", { body: { path: projDir, confirm: true } })).status, 201);

    assert.equal(errorCode((await api(app, "POST", `/api/v1/sessions/${s.id}/attachments`, { body: { name: "f.txt", text: "hi" } })).json), ERROR_CODES.POLICY_APPROVAL_REQUIRED);
    assert.equal((await api(app, "POST", `/api/v1/sessions/${s.id}/attachments`, { body: { name: "f.txt", text: "hi", confirm: true } })).status, 201);

    assert.equal(errorCode((await api(app, "GET", `/api/v1/sessions/${s.id}/export?format=md`)).json), ERROR_CODES.POLICY_APPROVAL_REQUIRED);
    const exported = await fetch(`${app.base}/api/v1/sessions/${s.id}/export?format=md&confirm=1`, {
      headers: { authorization: `Bearer ${app.token}` },
    });
    assert.equal(exported.status, 200);
    assert.ok((await exported.text()).includes("# 策略接缝"));

    assert.equal(errorCode((await api(app, "POST", "/api/v1/lifecycle/cleanup", { body: { kinds: ["empty_drafts"], confirm: true } })).json), ERROR_CODES.POLICY_DENIED);

    // 还原，别影响后续用例。
    await api(app, "PUT", "/api/v1/security/execution-policy", {
      body: { actions: { project_register: "allow", attachment_upload: "allow", data_export: "allow", data_cleanup: "allow" } },
    });
  });
});
