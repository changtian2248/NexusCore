/**
 * 8.5：换机迁移真实演练（两台模拟机器 A / B 的独立数据目录 + HOME）。
 * 逐项比对：设置（ui preferences / dispatch rules / quota windows）、记忆、团队状态；
 * 会话记录作为独立附加项单独核验。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createApp } from "../src/app.js";

async function waitBackupJob(app: Awaited<ReturnType<typeof createApp>>, jobId: string): Promise<string> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const job = app.backup.getJob(jobId);
    if (job.status === "succeeded") return job.backup_id ?? "";
    if (job.status === "failed") throw new Error(`backup/restore job failed: ${JSON.stringify(job.error)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`backup/restore job ${jobId} timed out`);
}

describe("8.5 换机迁移真实演练（机器 A → 机器 B）", () => {
  it("导出签名备份 ZIP，导入全新机器 B：设置/记忆/团队逐项一致，会话记录附加项完整，本机令牌不搬迁", async () => {
    const dirA = mkdtempSync(join(tmpdir(), "nxc-s85-A-"));
    const dirB = mkdtempSync(join(tmpdir(), "nxc-s85-B-"));
    const xferDir = mkdtempSync(join(tmpdir(), "nxc-s85-xfer-"));
    const homeA = join(dirA, "home");
    const homeB = join(dirB, "home");
    const zipPath = join(xferDir, "machine-a.zip");

    const appA = await createApp(
      { ...process.env, HOME: homeA, NEXUSCORE_DATA_DIR: dirA, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: "token-A" },
      undefined,
      // 演练调用 credentials.initialize()，Windows/桌面环境默认走系统凭据库（无口令），需显式指定口令库。
      {
        missions: { startWorker: false },
        teams: { startWorker: false },
        nxmAutomation: { startWorker: false },
        backup: { homeDir: homeA },
        a4: { credentials: { backend: "passphrase_vault" } },
      },
    );
    let signerFingerprint = "";
    let expectedTeamId = "";
    let expectedSessionId = "";
    let expectedScopeId = "";
    let expectedMemoryId = "";
    let expectedRuleId = "";
    let expectedWindowId = "";
    let expectedMsgId = "";

    try {
      // 1. 在机器 A 写入：设置 + 分工规则 + 额度窗口 + 记忆 + 会话 + 团队（含消息）
      appA.store.setKv("ui.preference.locale", JSON.stringify("en"), new Date().toISOString());
      appA.store.setKv("b8.concurrency", JSON.stringify({ global: 2, per_harness: 1 }), new Date().toISOString());

      const rule = appA.dispatch.createRule({
        name: "ui-to-codex-drill",
        enabled: true,
        priority: 300,
        task_kind: "ui",
        path_globs: ["apps/desktop/renderer/**"],
        target_harness_id: "codex",
        reason: "换机迁移演练规则",
      });
      expectedRuleId = rule.id;

      const win = appA.quotaCenter.upsertWindow({
        provider_id: "openai-codex",
        harness: "codex",
        label: "Plus 5h",
        window_kind: "five_hours",
        unit: "percent",
        limit: 100,
        used: 42,
        source: "manual",
      });
      expectedWindowId = win.id;

      const scope = appA.memory.createScope({ kind: "owner" }, { kind: "user", name: "drill-scope", owner: "owner" });
      expectedScopeId = scope.id;
      const baseA = appA.server.url;
      const authA = { Authorization: "Bearer token-A", "Content-Type": "application/json" };
      const memRes = await fetch(`${baseA}/api/v1/memory/scopes/${scope.id}/entries`, {
        method: "POST",
        headers: authA,
        body: JSON.stringify({
          scope_id: scope.id,
          type: "user",
          title: "换机记忆标题",
          summary: "换机演练偏好",
          body_md: "青柠喜欢先看中文总报告",
        }),
      });
      assert.equal(memRes.status, 201, `memory create failed: ${await memRes.clone().text()}`);
      expectedMemoryId = ((await memRes.json()) as { entry: { id: string } }).entry.id;

      const session = ((await (
        await fetch(`${baseA}/api/v1/sessions`, {
          method: "POST",
          headers: authA,
          body: JSON.stringify({ title: "A 机主会话", harness: "mock" }),
        })
      ).json()) as { session: { id: string } }).session;
      expectedSessionId = session.id;

      // 跑一轮真实 mock 消息（作为会话记录附加项）
      await fetch(`${baseA}/api/v1/sessions/${session.id}/messages`, {
        method: "POST",
        headers: authA,
        body: JSON.stringify({ text: "machine-a-hello" }),
      });
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const cur = appA.store.getSession(session.id);
        if (cur?.status === "idle") break;
        await new Promise((r) => setTimeout(r, 25));
      }

      const teamRes = (await (
        await fetch(`${baseA}/api/v1/teams`, {
          method: "POST",
          headers: authA,
          body: JSON.stringify({
            name: "drill-team",
            parent_session_id: session.id,
            lead: { name: "lead", harness_id: "mock" },
            members: [{ name: "worker", harness_id: "mock" }],
          }),
        })
      ).json()) as { team: { id: string }; members: Array<{ id: string; role: string }> };
      expectedTeamId = teamRes.team.id;
      const lead = teamRes.members.find((m) => m.role === "lead")!;
      const worker = teamRes.members.find((m) => m.role === "member")!;
      const msgRes = (await (
        await fetch(`${baseA}/api/v1/teams/${expectedTeamId}/messages`, {
          method: "POST",
          headers: authA,
          body: JSON.stringify({ from_member_id: lead.id, kind: "dm", to_member_id: worker.id, body: "请接手换机测试" }),
        })
      ).json()) as { message: { id: string } };
      expectedMsgId = msgRes.message.id;

      // 初始化凭据库并导出 full 签名备份包（含会话记录附加项；不含本机身份令牌）
      appA.credentials.initialize("drill-vault-pass");
      const job = await appA.backup.createBackupJob({
        preset: "full",
        scope: { mode: "all" },
        include_sessions: true,
        password: "DrillBackupPassword!2026",
      });
      const backupId = await waitBackupJob(appA, job.id);
      const detail = appA.backup.getBackup(backupId);
      signerFingerprint = (detail as { signer_fingerprint?: string }).signer_fingerprint ?? appA.backup.listPresets().own_fingerprint ?? "";
      assert.ok(signerFingerprint.length > 0, "导出包必须带 Ed25519 签名指纹");

      const exportRes = await fetch(`${baseA}/api/v1/backups/${backupId}/export`, {
        headers: { Authorization: "Bearer token-A" },
      });
      assert.equal(exportRes.status, 200);
      writeFileSync(zipPath, Buffer.from(await exportRes.arrayBuffer()));
    } finally {
      await appA.close();
    }

    // 2. 启动全新机器 B（独立数据目录与 HOME）
    const appB = await createApp(
      { ...process.env, HOME: homeB, NEXUSCORE_DATA_DIR: dirB, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: "token-B" },
      undefined,
      // 与机器 A 一致，显式走口令库，保证全平台都能真跑完整导入与凭据初始化流程。
      {
        missions: { startWorker: false },
        teams: { startWorker: false },
        nxmAutomation: { startWorker: false },
        backup: { homeDir: homeB },
        a4: { credentials: { backend: "passphrase_vault" } },
      },
    );
    try {
      appB.credentials.initialize("drill-vault-pass-B");
      const imported = await appB.backup.importBackup(zipPath);
      // 首次从陌生签名者导入必须显式信任指纹
      const preview = await appB.backup.previewRestore(imported.id, {
        password: "DrillBackupPassword!2026",
        trust_signer_fingerprint: signerFingerprint,
      });
      assert.ok(preview.categories.length > 0);

      const restoreJob = await appB.backup.createRestoreJob(imported.id, {
        password: "DrillBackupPassword!2026",
        confirm: true,
        trust_signer_fingerprint: signerFingerprint,
        strategy: "replace",
      });
      await waitBackupJob(appB, restoreJob.id);

      // 3. 逐项比对：设置 / 分工规则 / 额度窗口 / 记忆 / 团队状态
      assert.equal(JSON.parse(appB.store.getKv("ui.preference.locale") ?? "null"), "en");
      assert.deepEqual(JSON.parse(appB.store.getKv("b8.concurrency") ?? "{}"), { global: 2, per_harness: 1 });
      assert.equal(appB.dispatch.getRule(expectedRuleId).name, "ui-to-codex-drill");
      assert.equal(appB.quotaCenter.listWindows().find((w) => w.id === expectedWindowId)?.used, 42);

      const memB = appB.memory.readEntry({ kind: "owner" }, expectedScopeId, expectedMemoryId);
      assert.equal(memB.entry.title, "换机记忆标题");
      assert.equal(memB.entry.body_md, "青柠喜欢先看中文总报告");

      const teamB = appB.store.getTeam(expectedTeamId);
      assert.equal(teamB?.name, "drill-team");
      const msgsB = appB.store.listTeamMessages(expectedTeamId);
      assert.equal(msgsB.length, 1);
      assert.equal(msgsB[0]!.id, expectedMsgId);
      assert.equal(msgsB[0]!.body, "请接手换机测试");

      // 安全核验：本机 identity_credentials 不该带到 B 机（防止跨机复用身份令牌）
      const credCountB = (appB.store.db.prepare("SELECT COUNT(*) AS n FROM identity_credentials").get() as { n: number }).n;
      assert.equal(credCountB, 0, "本机签发的 identity_credentials 不得随备份搬到机器 B");

      // 4. 独立附加项核验：会话记录完整无损
      const sessionB = appB.store.getSession(expectedSessionId);
      assert.equal(sessionB?.title, "A 机主会话");
      const eventsB = appB.store.listEvents(0, 100, expectedSessionId);
      assert.ok(eventsB.some((e) => e.data_json.includes("machine-a-hello")), "附加项会话事件记录必须完整");
    } finally {
      await appB.close();
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
      rmSync(xferDir, { recursive: true, force: true });
    }
  });
});
