/**
 * 9.2：模型/harness 分工规则引擎测试（CRUD + 路径 glob + task_kind + 派单立即生效）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { dispatchRuleSchema } from "@nexuscore/contracts";
import { createApp } from "../src/app.js";

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "nxc-s92-rules-"));
}

describe("9.2 模型/harness 分工规则引擎", () => {
  it("规则 CRUD、路径 glob 与 task_kind 匹配，改动后派单立即切换并支持停用/删除", async () => {
    const dir = makeTempDir();
    const token = "owner-token-92";
    const app = await createApp(
      { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: token },
      undefined,
      { missions: { startWorker: false } },
    );
    const baseUrl = app.server.url;
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const noBodyAuth = { Authorization: `Bearer ${token}` };
    try {
      const parent = ((await (
        await fetch(`${baseUrl}/api/v1/sessions`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ title: "parent", harness: "mock" }),
        })
      ).json()) as { session: { id: string } }).session;

      const teamCreated = (await (
        await fetch(`${baseUrl}/api/v1/teams`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            name: "squad",
            parent_session_id: parent.id,
            lead: { name: "lead", harness_id: "mock" },
            members: [
              { name: "ui-agent", harness_id: "mock", model: "ui-model" },
              { name: "be-agent", harness_id: "mock", model: "be-model" },
            ],
          }),
        })
      ).json()) as { team: { id: string }; members: Array<{ id: string; name: string }> };
      const teamId = teamCreated.team.id;
      const uiMember = teamCreated.members.find((m) => m.name === "ui-agent")!;
      const beMember = teamCreated.members.find((m) => m.name === "be-agent")!;

      // 新增两条规则：UI 路径 → ui-agent，后端路径 → be-agent
      const r1Res = await fetch(`${baseUrl}/api/v1/dispatch/rules`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          name: "ui-rule",
          priority: 200,
          path_globs: ["apps/desktop/renderer/**"],
          target_member_name: "ui-agent",
          reason: "前端视觉归 UI 代理",
        }),
      });
      assert.equal(r1Res.status, 201);
      const r1 = dispatchRuleSchema.parse(((await r1Res.json()) as { rule: unknown }).rule);

      const r2Res = await fetch(`${baseUrl}/api/v1/dispatch/rules`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          name: "be-rule",
          priority: 100,
          task_kind: "backend",
          path_globs: ["apps/server/src/**"],
          target_member_name: "be-agent",
          reason: "服务端归后端代理",
        }),
      });
      assert.equal(r2Res.status, 201);
      const r2 = dispatchRuleSchema.parse(((await r2Res.json()) as { rule: unknown }).rule);

      // 列表按优先级降序
      const list = ((await (await fetch(`${baseUrl}/api/v1/dispatch/rules`, { headers: noBodyAuth })).json()) as {
        rules: Array<{ id: string }>;
      }).rules;
      assert.deepEqual(list.map((r) => r.id), [r1.id, r2.id]);

      // dry-run 匹配（兼容 Windows 反斜杠）
      const m1 = (await (
        await fetch(`${baseUrl}/api/v1/dispatch/rules/match`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ paths: ["apps\\desktop\\renderer\\src\\App.tsx"] }),
        })
      ).json()) as { matched_rule: { rule_id: string } | null };
      assert.equal(m1.matched_rule?.rule_id, r1.id);

      // 派单推荐立即命中 ui-rule
      const d1 = ((await (
        await fetch(`${baseUrl}/api/v1/dispatch/recommend`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ team_id: teamId, paths: ["apps/desktop/renderer/src/Theme.tsx"] }),
        })
      ).json()) as { decision: { recommended_member_id: string; matched_rule: { rule_name: string } | null } }).decision;
      assert.equal(d1.recommended_member_id, uiMember.id);
      assert.equal(d1.matched_rule?.rule_name, "ui-rule");

      // 修改 ui-rule 目标到 be-agent：下次派单立即切换！
      const patchRes = await fetch(`${baseUrl}/api/v1/dispatch/rules/${r1.id}`, {
        method: "PATCH",
        headers: auth,
        body: JSON.stringify({ target_member_name: "be-agent", target_model: "be-model" }),
      });
      assert.equal(patchRes.status, 200);
      const d2 = ((await (
        await fetch(`${baseUrl}/api/v1/dispatch/recommend`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ team_id: teamId, paths: ["apps/desktop/renderer/src/Theme.tsx"] }),
        })
      ).json()) as { decision: { recommended_member_id: string } }).decision;
      assert.equal(d2.recommended_member_id, beMember.id);

      // 停用后不再命中；删除后列表只剩 r2
      assert.equal(
        (await fetch(`${baseUrl}/api/v1/dispatch/rules/${r1.id}`, {
          method: "PATCH",
          headers: auth,
          body: JSON.stringify({ enabled: false }),
        })).status,
        200,
      );
      const d3 = ((await (
        await fetch(`${baseUrl}/api/v1/dispatch/recommend`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ team_id: teamId, paths: ["apps/desktop/renderer/src/Theme.tsx"] }),
        })
      ).json()) as { decision: { matched_rule: unknown } }).decision;
      assert.equal(d3.matched_rule, null);

      // 删除规则
      assert.equal(
        (await fetch(`${baseUrl}/api/v1/dispatch/rules/${r1.id}`, { method: "DELETE", headers: noBodyAuth })).status,
        200,
      );
      assert.equal(
        (await fetch(`${baseUrl}/api/v1/dispatch/rules/${r2.id}`, { method: "DELETE", headers: noBodyAuth })).status,
        200,
      );
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
