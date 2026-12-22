import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../src/app.js";
import { concurrencyLimits } from "../src/teams/worker.js";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("Stage 7 gaps: notifications, event tail/before_seq, session context, per-pool concurrency, native skills/plugins sync", async () => {
  const dir = makeTempDir("nxc-s7-gaps-");
  const ws = makeTempDir("nxc-s7-ws-");
  const token = "s7-gaps-test-token-123456";
  let app: Awaited<ReturnType<typeof createApp>> | null = null;
  try {
    app = await createApp(
      {
        NEXUSCORE_DATA_DIR: dir,
        NEXUSCORE_HOST: "127.0.0.1",
        NEXUSCORE_PORT: "0",
        NEXUSCORE_AUTH_TOKEN: token,
        NEXUSCORE_CREDENTIAL_BACKEND: "passphrase_vault",
        NEXUSCORE_VAULT_PASSPHRASE: "s7-gaps-passphrase-123",
      },
      undefined,
      {
        teams: { startWorker: false },
        missions: { startWorker: false },
        nxmAutomation: { startWorker: false },
      },
    );
    const base = app.server.url;
    const req = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(base + path, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const json = (await res.json()) as Record<string, unknown>;
      return { status: res.status, json };
    };

    // 1. Notifications beyond 5 mission events + kind filter
    app.missions.appendEvent("m_test", "mission.paused", { mission: { title: "M", status: "paused" }, reason: "manual" });
    app.teams.emitEvent("t_test", "team.completed", { team: { name: "T" }, closeout: { summary: "ok" } });
    app.quotaCenter.enterCooldown({
      harness: "claude-code",
      source: "manual",
      auto_resume: true,
      duration_seconds: 60,
      reason: "test cooldown",
    });
    const allNotes = await req("GET", "/api/v1/notifications?limit=50");
    assert.equal(allNotes.status, 200);
    const kinds = (allNotes.json["notifications"] as Array<{ kind: string }>).map((n) => n.kind);
    assert.ok(kinds.includes("mission.paused"), `missing mission.paused in ${kinds}`);
    assert.ok(kinds.includes("team.completed"), `missing team.completed in ${kinds}`);
    assert.ok(kinds.some((k) => k.startsWith("quota.cooldown.")), `missing quota.cooldown.* in ${kinds}`);

    const quotaOnly = await req("GET", "/api/v1/notifications?kind=quota.");
    assert.equal(quotaOnly.status, 200);
    assert.ok((quotaOnly.json["notifications"] as Array<{ kind: string }>).every((n) => n.kind.startsWith("quota.")));

    // 2. Event endpoints: tail & before_seq on global, mission, team
    const now = new Date().toISOString();
    app.store.db.prepare(
      `INSERT INTO sessions (id, title, harness, model, status, adapter_protocol_version, created_at, updated_at)
       VALUES (?, ?, 'claude-code', 'm-ctx', 'idle', 1, ?, ?)`,
    ).run("s_ev", "ev-test", now, now);
    for (let i = 1; i <= 5; i += 1) {
      app.store.appendEvent({
        session_id: "s_ev",
        turn_id: null,
        ts: now,
        type: "item.text.delta",
        data_json: JSON.stringify({ item_id: `i${i}`, delta: `d${i}` }),
      });
    }
    const tailRes = await req("GET", "/api/v1/events?session_id=s_ev&tail=true&limit=2");
    assert.equal(tailRes.status, 200);
    const tailEvents = tailRes.json["events"] as Array<{ seq: number }>;
    assert.equal(tailEvents.length, 2);
    assert.ok(tailEvents[0]!.seq < tailEvents[1]!.seq);
    assert.equal(tailRes.json["has_more"], true);
    const beforeRes = await req("GET", `/api/v1/events?session_id=s_ev&before_seq=${tailRes.json["first_seq"]}&limit=2`);
    const beforeEvents = beforeRes.json["events"] as Array<{ seq: number }>;
    assert.equal(beforeEvents.length, 2);
    assert.ok(beforeEvents[1]!.seq < tailEvents[0]!.seq);
    assert.equal(beforeRes.json["has_more"], true);

    const mRes = await req("POST", "/api/v1/missions", {
      title: "m-ev",
      purpose: "test events",
      objective: "verify before_seq and tail",
      deadline: null,
      review_interval: null,
      completion_policy: { on_target: "complete", on_behind: "report", on_deadline: "report" },
      decision_authority: "strict_supervision",
      behavior_tendency: "faithful_executor",
      resource_strategy: "lean",
    });
    assert.equal(mRes.status, 201, JSON.stringify(mRes.json));
    const missionId = (mRes.json["mission"] as { id: string }).id;
    app.missions.appendEvent(missionId, "mission.paused", { reason: "r1" });
    app.missions.appendEvent(missionId, "mission.resumed", { reason: "r2" });
    app.missions.appendEvent(missionId, "mission.stopped", { reason: "r3" });
    const mTail = await req("GET", `/api/v1/missions/${missionId}/events?tail=true&limit=2`);
    assert.equal(mTail.status, 200);
    assert.equal((mTail.json["events"] as unknown[]).length, 2);
    assert.equal(mTail.json["has_more"], true);

    const teamCreated = await app.teams.createTeam({
      name: "t-ev",
      parent_session_id: "s_ev",
      workspace_path: ws,
      lead: { name: "lead", harness_id: "claude-code" },
    });
    const team = teamCreated.team;
    app.teams.emitEvent(team.id, "team.paused", { team: { name: "t-ev" } });
    app.teams.emitEvent(team.id, "team.resumed", { team: { name: "t-ev" } });
    const tTail = await req("GET", `/api/v1/teams/${team.id}/events?tail=true&limit=2`);
    assert.equal(tTail.status, 200);
    assert.equal((tTail.json["events"] as unknown[]).length, 2);
    assert.equal(tTail.json["has_more"], true);

    // 3. Context usage endpoint (real receipt + catalog limit, and honest unknown)
    const provRes = await req("POST", "/api/v1/providers", {
      name: "ctx-prov",
      protocol: "anthropic_compat",
      base_url: "https://api.example.com",
      default_model: "m-ctx",
      models: [{ id: "m-ctx", label: "m-ctx", source: "user_entered", context_tokens: 100000, max_output_tokens: 8192, multimodal: false, efforts: [] }],
    });
    const provId = (provRes.json["provider"] as { id: string }).id;
    const instRes = await req("POST", "/api/v1/instances", {
      name: "ctx-inst",
      harness: "claude-code",
      provider_id: provId,
      defaults: { model: "m-ctx" },
    });
    const instId = (instRes.json["instance"] as { id: string }).id;
    app.providers.bindSession("s_ev", instId);
    app.store.db.prepare(
      `INSERT INTO usage_receipts (id, entry, lane, status, session_id, actor_kind, harness, reserved_tokens, settled_tokens, input_tokens, cache_read_tokens, output_tokens, total_tokens, usage_source, total_source, outcome, created_at, updated_at)
       VALUES (?, 'interactive', 'interactive', 'settled', 's_ev', 'user', 'claude-code', 50000, 25000, 20000, 4000, 1000, 25000, 'provider', 'provider', 'succeeded', ?, ?)`,
    ).run("rc_ctx_1", now, now);
    const ctxRes = await req("GET", "/api/v1/sessions/s_ev/context");
    assert.equal(ctxRes.status, 200);
    assert.equal(ctxRes.json["context_limit_tokens"], 100000);
    assert.equal(ctxRes.json["limit_source"], "model_catalog");
    assert.equal(ctxRes.json["used_tokens"], 24000);
    assert.equal(ctxRes.json["utilization_ratio"], 0.24);
    assert.equal(ctxRes.json["usage_source"], "provider");

    // 4. Per-pool concurrency limits
    const setConc = await req("PUT", "/api/v1/dispatch/concurrency", {
      global: 5,
      per_harness: 3,
      per_pool_default: 2,
      per_pool: { pool_alpha: 1 },
    });
    assert.equal(setConc.status, 200);
    const limits = concurrencyLimits(app.store);
    assert.equal(limits.global, 5);
    assert.equal(limits.per_pool_default, 2);
    assert.equal(limits.per_pool["pool_alpha"], 1);

    // 5. Native skills/plugins directory scan & idempotent sync (symlinks skipped)
    const instHome = (instRes.json["instance"] as { home_path: string }).home_path;
    mkdirSync(join(instHome, "skills", "my-skill"), { recursive: true });
    writeFileSync(join(instHome, "skills", "my-skill", "SKILL.md"), "# skill\n");
    mkdirSync(join(instHome, "plugins", "my-plugin"), { recursive: true });
    writeFileSync(join(instHome, "plugins", "my-plugin", "index.js"), "// plugin\n");
    mkdirSync(join(ws, "skills", "ws-skill"), { recursive: true });
    symlinkSync("/etc/hosts", join(instHome, "skills", "evil-link"));

    const scanRes = await req("GET", `/api/v1/extensions/native-dirs?workspace=${encodeURIComponent(ws)}`);
    assert.equal(scanRes.status, 200);
    const sources = scanRes.json["sources"] as Array<{ kind: string; items: Array<{ name: string }> }>;
    const allNames = sources.flatMap((s) => s.items.map((i) => i.name));
    assert.ok(allNames.includes("my-skill"));
    assert.ok(allNames.includes("my-plugin"));
    assert.ok(allNames.includes("ws-skill"));
    assert.ok(!allNames.includes("evil-link"), "symlinks must be skipped");

    const sync1 = await req("POST", "/api/v1/extensions/sync-native", { workspace: ws });
    assert.equal(sync1.status, 200);
    assert.equal(sync1.json["inserted"], 3);
    assert.equal(sync1.json["updated"], 0);

    const sync2 = await req("POST", "/api/v1/extensions/sync-native", { workspace: ws });
    assert.equal(sync2.status, 200);
    assert.equal(sync2.json["inserted"], 0);
    assert.equal(sync2.json["updated"], 3);
  } finally {
    if (app) await app.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(ws, { recursive: true, force: true });
  }
});
