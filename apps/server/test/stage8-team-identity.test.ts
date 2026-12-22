/**
 * 8.6：NexusCore 自签发团队身份令牌（不绑定任何第三方 harness 凭据）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  TEAM_IDENTITY_TOKEN_PREFIX,
  teamIdentitySchema,
  verifyTeamMessageIdentityResponseSchema,
} from "@nexuscore/contracts";
import { createApp } from "../src/app.js";

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "nxc-s86-ident-"));
}

async function createTeamFixture(dir: string) {
  const token = "owner-test-token-86";
  const app = await createApp({
    ...process.env,
    NEXUSCORE_DATA_DIR: dir,
    NEXUSCORE_PORT: "0",
    NEXUSCORE_AUTH_TOKEN: token,
  });
  const baseUrl = app.server.url;
  const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  const parentRes = await fetch(`${baseUrl}/api/v1/sessions`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ title: "parent", harness: "mock" }),
  });
  assert.equal(parentRes.status, 201);
  const parent = ((await parentRes.json()) as { session: { id: string } }).session;

  const teamRes = await fetch(`${baseUrl}/api/v1/teams`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      name: "alpha",
      parent_session_id: parent.id,
      lead: { name: "lead", harness_id: "mock" },
      members: [{ name: "worker", harness_id: "mock" }],
    }),
  });
  assert.equal(teamRes.status, 201);
  const created = (await teamRes.json()) as {
    team: { id: string; lead_member_id: string };
    members: Array<{ id: string; name: string; role: string }>;
  };
  const lead = created.members.find((m) => m.role === "lead")!;
  const worker = created.members.find((m) => m.role === "member")!;
  return { app, baseUrl, auth, token, teamId: created.team.id, lead, worker };
}

describe("8.6 团队自签发身份令牌", () => {
  it("创建团队自动签发 lead/member 身份；只露指纹不露明文；消息带可核验摘要", async () => {
    const dir = makeTempDir();
    const { app, baseUrl, auth, teamId, lead, worker } = await createTeamFixture(dir);
    try {
      const idRes = await fetch(`${baseUrl}/api/v1/teams/${teamId}/identity`, { headers: auth });
      assert.equal(idRes.status, 200);
      const body = (await idRes.json()) as { identities: unknown[] };
      assert.equal(body.identities.length, 2);
      const identities = body.identities.map((i) => teamIdentitySchema.parse(i));
      const leadId = identities.find((i) => i.member_id === lead.id)!;
      const workerId = identities.find((i) => i.member_id === worker.id)!;

      assert.equal(leadId.issuer, "nexuscore");
      assert.equal(leadId.token_source, "nexuscore_team_identity");
      assert.ok(leadId.scopes.includes("team:broadcast"));
      assert.ok(!workerId.scopes.includes("team:broadcast"));
      assert.equal(leadId.fingerprint.length, 16);
      assert.ok(!JSON.stringify(body).includes(TEAM_IDENTITY_TOKEN_PREFIX), "身份列表绝不泄露明文令牌");

      // 发消息后带身份审计字段且可通过 verify 接口核验
      const msgRes = await fetch(`${baseUrl}/api/v1/teams/${teamId}/messages`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ from_member_id: lead.id, kind: "broadcast", body: "hello team" }),
      });
      assert.equal(msgRes.status, 201);
      const sent = (await msgRes.json()) as {
        message: {
          id: string;
          identity_source: string;
          identity_credential_id: string;
          identity_fingerprint: string;
          identity_digest: string;
        };
      };
      assert.equal(sent.message.identity_source, "nexuscore_team_identity");
      assert.equal(sent.message.identity_credential_id, leadId.credential_id);
      assert.equal(sent.message.identity_fingerprint, leadId.fingerprint);
      assert.ok(sent.message.identity_digest.length === 64);

      const verifyRes = await fetch(
        `${baseUrl}/api/v1/teams/${teamId}/messages/${sent.message.id}/verify`,
        { headers: auth },
      );
      assert.equal(verifyRes.status, 200);
      const verified = verifyTeamMessageIdentityResponseSchema.parse(await verifyRes.json());
      assert.equal(verified.verified, true);
      assert.equal(verified.identity_source, "nexuscore_team_identity");

      // 篡改正文后核验必须失败
      app.store.db.prepare("UPDATE team_messages SET body = 'tampered' WHERE id = ?").run(sent.message.id);
      const tamperedRes = await fetch(
        `${baseUrl}/api/v1/teams/${teamId}/messages/${sent.message.id}/verify`,
        { headers: auth },
      );
      const tampered = verifyTeamMessageIdentityResponseSchema.parse(await tamperedRes.json());
      assert.equal(tampered.verified, false);
      assert.match(tampered.reason, /不匹配|mismatch/i);

      // 模拟旧版无身份字段消息：诚实返回 verified=false
      app.store.db
        .prepare("UPDATE team_messages SET identity_source = NULL, identity_digest = NULL WHERE id = ?")
        .run(sent.message.id);
      const legacy = verifyTeamMessageIdentityResponseSchema.parse(
        await (await fetch(`${baseUrl}/api/v1/teams/${teamId}/messages/${sent.message.id}/verify`, { headers: auth })).json(),
      );
      assert.equal(legacy.verified, false);
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("轮换令牌、权限收窄、防冒充、防越权与离队/归档自动吊销", async () => {
    const dir = makeTempDir();
    const { app, baseUrl, auth, teamId, lead, worker } = await createTeamFixture(dir);
    try {
      // 轮换 lead 令牌
      const rotLead1 = (await (
        await fetch(`${baseUrl}/api/v1/teams/${teamId}/identity/rotate`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({}),
        })
      ).json()) as { token: string; identity: { credential_id: string } };
      assert.ok(rotLead1.token.startsWith(TEAM_IDENTITY_TOKEN_PREFIX));

      // 再轮换一次：旧令牌立刻失效
      const rotLead2 = (await (
        await fetch(`${baseUrl}/api/v1/teams/${teamId}/identity/rotate`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ member_id: lead.id }),
        })
      ).json()) as { token: string; identity: { credential_id: string } };
      assert.notEqual(rotLead1.token, rotLead2.token);

      const oldRes = await fetch(`${baseUrl}/api/v1/teams/${teamId}/messages`, {
        method: "POST",
        headers: { Authorization: `Bearer ${rotLead1.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from_member_id: lead.id, kind: "broadcast", body: "stale" }),
      });
      assert.equal(oldRes.status, 401);

      // 新 lead 令牌可以给本团队广播和查身份元数据
      const newLeadBroadcast = await fetch(`${baseUrl}/api/v1/teams/${teamId}/messages`, {
        method: "POST",
        headers: { Authorization: `Bearer ${rotLead2.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from_member_id: lead.id, kind: "broadcast", body: "valid lead msg" }),
      });
      assert.equal(newLeadBroadcast.status, 201);
      const sent = (await newLeadBroadcast.json()) as { message: { identity_credential_id: string } };
      assert.equal(sent.message.identity_credential_id, rotLead2.identity.credential_id);

      const selfMeta = await fetch(`${baseUrl}/api/v1/teams/${teamId}/identity`, {
        headers: { Authorization: `Bearer ${rotLead2.token}` },
      });
      assert.equal(selfMeta.status, 200);

      // lead 令牌也不能碰主人面接口（备份/设置/审批）或其他团队
      assert.equal(
        (await fetch(`${baseUrl}/api/v1/backups`, { headers: { Authorization: `Bearer ${rotLead2.token}` } })).status,
        403,
      );
      assert.equal(
        (await fetch(`${baseUrl}/api/v1/teams/other-team/identity`, { headers: { Authorization: `Bearer ${rotLead2.token}` } })).status,
        403,
      );

      // 轮换 member 令牌：不能冒充 lead、不能广播、可以发 DM
      const rotWorker = (await (
        await fetch(`${baseUrl}/api/v1/teams/${teamId}/identity/rotate`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ member_id: worker.id }),
        })
      ).json()) as { token: string };
      const workerHeaders = { Authorization: `Bearer ${rotWorker.token}`, "Content-Type": "application/json" };

      assert.equal(
        (await fetch(`${baseUrl}/api/v1/teams/${teamId}/messages`, {
          method: "POST",
          headers: workerHeaders,
          body: JSON.stringify({ from_member_id: lead.id, kind: "dm", to_member_id: worker.id, body: "spoof" }),
        })).status,
        403,
      );
      assert.equal(
        (await fetch(`${baseUrl}/api/v1/teams/${teamId}/messages`, {
          method: "POST",
          headers: workerHeaders,
          body: JSON.stringify({ from_member_id: worker.id, kind: "broadcast", body: "nope" }),
        })).status,
        403,
      );
      assert.equal(
        (await fetch(`${baseUrl}/api/v1/teams/${teamId}/messages`, {
          method: "POST",
          headers: workerHeaders,
          body: JSON.stringify({ from_member_id: worker.id, kind: "dm", to_member_id: lead.id, body: "hi lead" }),
        })).status,
        201,
      );

      // 移除成员后，其令牌立即 401
      const remRes = await fetch(`${baseUrl}/api/v1/teams/${teamId}/members/${worker.id}/remove`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({}),
      });
      assert.equal(remRes.status, 200);
      assert.equal(
        (await fetch(`${baseUrl}/api/v1/teams/${teamId}/messages`, {
          method: "POST",
          headers: workerHeaders,
          body: JSON.stringify({ from_member_id: worker.id, kind: "dm", to_member_id: lead.id, body: "after remove" }),
        })).status,
        401,
      );

      // 归档团队后，lead 令牌立即 401
      const archRes = await fetch(`${baseUrl}/api/v1/teams/${teamId}/archive`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({}),
      });
      assert.equal(archRes.status, 200);
      assert.equal(
        (await fetch(`${baseUrl}/api/v1/teams/${teamId}/identity`, {
          headers: { Authorization: `Bearer ${rotLead2.token}` },
        })).status,
        401,
      );
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
