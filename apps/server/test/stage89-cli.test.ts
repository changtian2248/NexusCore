/**
 * 阶段 8/9 新增 20 条 CLI 命令真跑测试（中英双语 + 退出码 + JSON 输出）。
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/app.js";

const CLI_MAIN = fileURLToPath(new URL("../src/cli/main.js", import.meta.url));

function runCli(args: string[], env: { dataDir: string; url: string; token: string; lang?: string }): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_MAIN, ...args, "--json"], {
      env: {
        ...process.env,
        NEXUSCORE_DATA_DIR: env.dataDir,
        NEXUSCORE_SERVER_URL: env.url,
        NEXUSCORE_AUTH_TOKEN: env.token,
        ...(env.lang ? { NEXUSCORE_LANG: env.lang } : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.once("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("阶段 8/9 新增 CLI 命令真跑", () => {
  it("20 条新命令全部经真实 CLI 进程打通，help 双语可用", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nxc-s89-cli-"));
    const token = "cli-s89-token";
    const app = await createApp(
      { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: token },
      undefined,
      { missions: { startWorker: false }, teams: { startWorker: false }, nxmAutomation: { startWorker: false } },
    );
    const env = { dataDir: dir, url: app.server.url, token };
    const must = async (args: string[], lang = "zh-CN") => {
      const res = await runCli(args, { ...env, lang });
      assert.equal(res.code, 0, `CLI failed: nexuscore ${args.join(" ")}\nstdout=${res.stdout}\nstderr=${res.stderr}`);
      return JSON.parse(res.stdout) as Record<string, unknown>;
    };

    try {
      // 双语 help 检查
      for (const helpArgs of [["quota", "--help"], ["dispatch", "--help"], ["team", "--help"], ["security", "--help"], ["ops", "--help"]]) {
        const zh = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
          const c = spawn(process.execPath, [CLI_MAIN, ...helpArgs], { env: { ...process.env, NEXUSCORE_LANG: "zh-CN" } });
          let out = ""; c.stdout.on("data", (d) => { out += d; }); c.once("exit", (code) => resolve({ code, stdout: out }));
        });
        const en = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
          const c = spawn(process.execPath, [CLI_MAIN, ...helpArgs], { env: { ...process.env, NEXUSCORE_LANG: "en" } });
          let out = ""; c.stdout.on("data", (d) => { out += d; }); c.once("exit", (code) => resolve({ code, stdout: out }));
        });
        assert.equal(zh.code, 0);
        assert.equal(en.code, 0);
        assert.ok(zh.stdout.length > 0 && en.stdout.length > 0);
      }

      // 8.6 team identity / identity-rotate / message-verify
      const sRes = await fetch(`${env.url}/api/v1/sessions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "cli-parent", harness: "mock" }),
      });
      const parentId = ((await sRes.json()) as { session: { id: string } }).session.id;
      const tRes = await fetch(`${env.url}/api/v1/teams`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "cli-team",
          parent_session_id: parentId,
          lead: { name: "lead", harness_id: "mock" },
          members: [{ name: "dev", harness_id: "mock" }],
        }),
      });
      const tData = (await tRes.json()) as { team: { id: string }; members: Array<{ id: string; role: string }> };
      const teamId = tData.team.id;
      const leadId = tData.members.find((m) => m.role === "lead")!.id;
      const mRes = await fetch(`${env.url}/api/v1/teams/${teamId}/messages`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from_member_id: leadId, kind: "broadcast", body: "cli hi" }),
      });
      const msgId = ((await mRes.json()) as { message: { id: string } }).message.id;

      const idList = await must(["team", "identity", teamId]);
      assert.equal((idList["identities"] as unknown[]).length, 2);
      const rot = await must(["team", "identity-rotate", teamId]);
      assert.ok(String(rot["token"]).startsWith("nxc_tid_"));
      const ver = await must(["team", "message-verify", teamId, msgId], "en");
      assert.equal(ver["verified"], true);

      // 9.1 quota * (8 条命令)
      const qWin = await must(["quota", "window-set", "--provider", "openai-codex", "--harness", "codex", "--window-kind", "five_hours", "--unit", "percent", "--limit", "100", "--used", "55", "--source", "manual"]);
      const winId = String((qWin["window"] as { id: string }).id);
      await must(["quota", "windows"]);
      await must(["quota", "status"]);
      const cd = await must(["quota", "cooldown-start", "--harness", "mock", "--duration-seconds", "120", "--source", "manual", "--reason", "cli-test"]);
      const cdId = String((cd["cooldown"] as { id: string }).id);
      await must(["quota", "cooldowns"]);
      await must(["quota", "tick"]);
      await must(["quota", "cooldown-clear", cdId]);
      await must(["quota", "window-delete", winId]);

      // 9.2 dispatch rule* (6 条命令)
      const rule = await must(["dispatch", "rule-create", "--name", "cli-ui-rule", "--path-globs", "apps/desktop/renderer/**", "--target-harness", "codex"]);
      const ruleId = String((rule["rule"] as { id: string }).id);
      await must(["dispatch", "rules"]);
      await must(["dispatch", "rule-show", ruleId]);
      const matched = await must(["dispatch", "rule-match", "--paths", "apps/desktop/renderer/src/App.tsx"]);
      assert.equal((matched["matched_rule"] as { rule_id: string }).rule_id, ruleId);
      await must(["dispatch", "rule-update", ruleId, "--enabled", "false"]);
      await must(["dispatch", "rule-delete", ruleId]);

      // 8.3 security sandbox / sandbox-verify
      const sbx = await must(["security", "sandbox"]);
      assert.equal(typeof sbx["supported"], "boolean");
      const sbxVerify = await must(["security", "sandbox-verify"]);
      if (process.platform === "linux" && sbx["supported"]) assert.equal(sbxVerify["verified"], true);

      // 9.5 ops resource-budget / resource-budget-set
      await must(["ops", "resource-budget"]);
      const rb = await must(["ops", "resource-budget-set", "--profile", "low_spec"]);
      assert.equal(rb["effective_profile"], "low_spec");
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
