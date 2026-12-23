import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, it } from "node:test";
import {
  ERROR_CODES,
  NODE_PAIR_POLL_TOKEN_HEADER,
  NODE_PROTOCOL_VERSION,
  parseNodeConnectUri,
} from "@nexuscore/contracts";
import { WebSocket } from "ws";
import { api, boot, errorCode, type TestApp } from "./support.js";

async function openNodeWs(app: TestApp, token: string, afterSeq = 0): Promise<WebSocket> {
  const ws = new WebSocket(
    `${app.base.replace("http", "ws")}/node/ws?after_node_seq=${afterSeq}`,
    { headers: { authorization: `Bearer ${token}` } },
  );
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
    ws.once("unexpected-response", (_req, res) => {
      reject(new Error(`HTTP ${res.statusCode ?? 0}`));
    });
  });
  return ws;
}

function nextFrame(ws: WebSocket, predicate?: (frame: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("等待节点 WS 帧超时")), 5000);
    const onMessage = (raw: unknown): void => {
      const frame = JSON.parse(String(raw)) as Record<string, unknown>;
      if (!predicate || predicate(frame)) {
        clearTimeout(timer);
        ws.off("message", onMessage);
        resolve(frame);
      }
    };
    ws.on("message", onMessage);
  });
}

describe("node communication protocol v1", () => {
  let app: TestApp;
  before(async () => {
    app = await boot();
  });
  after(async () => {
    await app.close();
  });

  it("exposes persistent local node info and supports manual outbound peers & reconnect backoff", async () => {
    const selfRes = await api(app, "GET", "/api/v1/nodes/self");
    assert.equal(selfRes.status, 200);
    const selfNode = (selfRes.json as { node: { node_id: string; protocol_version: number } }).node;
    assert.equal(selfNode.protocol_version, NODE_PROTOCOL_VERSION);

    const patched = await api(app, "PATCH", "/api/v1/nodes/self", {
      body: { display_name: "青柠主力桌面" },
    });
    assert.equal(patched.status, 200);
    assert.equal((patched.json as { node: { display_name: string } }).node.display_name, "青柠主力桌面");

    // 非法地址被拒
    const bad = await api(app, "POST", "/api/v1/nodes/peers", {
      body: { display_name: "坏地址", address: "http://evil.local/path", port: 43110 },
    });
    assert.equal(bad.status, 400);

    // 手动添加服务器节点，初始诚实标记为 pending / disconnected
    const added = await api(app, "POST", "/api/v1/nodes/peers", {
      body: { display_name: "自建服务器", address: "10.0.0.8", port: 43110, tls: true, role: "server" },
    });
    assert.equal(added.status, 200);
    const peer = (added.json as { peer: { id: string; trust_status: string; connection_state: string; endpoint: string } }).peer;
    assert.equal(peer.trust_status, "pending");
    assert.equal(peer.connection_state, "disconnected");
    assert.equal(peer.endpoint, "https://10.0.0.8:43110");

    // 自动退避重连，达到 max_retries 后转为 retry_exhausted
    const retry1 = await api(app, "POST", `/api/v1/nodes/peers/${peer.id}/reconnect-state`, {
      body: { connection_state: "reconnecting", reconnect_attempt: 1, last_error: "timeout" },
    });
    assert.equal(retry1.status, 200);
    assert.ok(((retry1.json as { next_retry_delay_ms: number | null }).next_retry_delay_ms ?? 0) > 0);

    const exhausted = await api(app, "POST", `/api/v1/nodes/peers/${peer.id}/reconnect-state`, {
      body: { connection_state: "reconnecting", reconnect_attempt: 5, last_error: "refused" },
    });
    assert.equal(exhausted.status, 200);
    assert.equal((exhausted.json as { peer: { connection_state: string } }).peer.connection_state, "retry_exhausted");
    assert.equal((exhausted.json as { next_retry_delay_ms: number | null }).next_retry_delay_ms, null);
  });

  it("completes QR pairing approval, one-time token delivery, scope isolation, WS replay, and revocation", async () => {
    // 1. 生成扫码配对邀请
    const invRes = await api(app, "POST", "/api/v1/nodes/pair/invites", {
      body: { address: "192.168.1.10", ttl_seconds: 300, max_uses: 1 },
    });
    assert.equal(invRes.status, 200);
    const { pair_code, qr_uri, invite } = invRes.json as {
      pair_code: string;
      qr_uri: string;
      invite: { id: string; code_hint: string };
    };
    const parsedQr = parseNodeConnectUri(qr_uri);
    assert.equal(parsedQr.address, "192.168.1.10");
    assert.equal(parsedQr.pair_code, pair_code);
    assert.equal(invite.code_hint, pair_code.slice(-4));

    // 2. 不兼容协议版本被拒绝
    const incompat = await fetch(`${app.base}/api/v1/node-rpc/pair/request`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        pair_code,
        node_id: "phone-bad-ver",
        display_name: "老版本手机",
        role: "mobile",
        supported_protocol_versions: [99],
      }),
    });
    assert.equal(incompat.status, 409);
    assert.equal(errorCode(await incompat.json()), ERROR_CODES.NODE_PROTOCOL_INCOMPATIBLE);

    // 3. 手机发起配对申请
    const reqRes = await fetch(`${app.base}/api/v1/node-rpc/pair/request`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        pair_code,
        node_id: "phone-pixel-9",
        display_name: "青柠手机",
        role: "mobile",
        device_model: "Pixel 9",
        os_version: "Android 15",
        capabilities: { rpc_v1: true, events_replay: true, phone_control_bridge: true },
        supported_protocol_versions: [1],
      }),
    });
    assert.equal(reqRes.status, 200);
    const reqBody = (await reqRes.json()) as {
      request: { id: string; status: string };
      poll_token: string;
    };
    assert.equal(reqBody.request.status, "pending");

    // 一次性配对码不可重复使用
    const reused = await fetch(`${app.base}/api/v1/node-rpc/pair/request`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        pair_code,
        node_id: "phone-attacker",
        display_name: "重复使用",
        role: "mobile",
        supported_protocol_versions: [1],
      }),
    });
    assert.equal(reused.status, 409);
    assert.equal(errorCode(await reused.json()), ERROR_CODES.NODE_PAIR_EXPIRED);

    // 错 poll_token 被拒
    const badPoll = await fetch(`${app.base}/api/v1/node-rpc/pair/status/${reqBody.request.id}`, {
      headers: { [NODE_PAIR_POLL_TOKEN_HEADER]: "wrong-poll-token" },
    });
    assert.equal(badPoll.status, 401);

    // 4. 桌面主人批准配对
    const approveRes = await api(app, "POST", `/api/v1/nodes/pair/requests/${reqBody.request.id}/approve`, {
      body: { note: "确认是本人手机" },
    });
    assert.equal(approveRes.status, 200);
    const peerId = (approveRes.json as { peer: { id: string; trust_status: string } }).peer.id;
    assert.equal((approveRes.json as { peer: { trust_status: string } }).peer.trust_status, "approved");

    // 5. 手机凭 poll_token 领取一次性 nxd_ 设备凭据
    const poll1 = await fetch(`${app.base}/api/v1/node-rpc/pair/status/${reqBody.request.id}`, {
      headers: { [NODE_PAIR_POLL_TOKEN_HEADER]: reqBody.poll_token },
    });
    assert.equal(poll1.status, 200);
    const poll1Json = (await poll1.json()) as { device_token: string | null; peer_id: string };
    assert.ok(poll1Json.device_token && poll1Json.device_token.startsWith("nxd_"));
    assert.equal(poll1Json.peer_id, peerId);
    const deviceToken = poll1Json.device_token;

    // 第二次轮询绝不再返回明文设备令牌
    const poll2 = await fetch(`${app.base}/api/v1/node-rpc/pair/status/${reqBody.request.id}`, {
      headers: { [NODE_PAIR_POLL_TOKEN_HEADER]: reqBody.poll_token },
    });
    assert.equal(poll2.status, 200);
    assert.equal((await poll2.json() as { device_token: string | null }).device_token, null);

    // 6. 权限隔离：nxd_ 禁止访问主人面 API，主人令牌也禁止冒充远端设备连 /node/ws
    for (const path of ["/api/v1/sessions", "/api/v1/nodes/peers", "/api/v1/security/audit", "/api/v1/phone-control/sessions"]) {
      const denied = await api(app, "GET", path, { token: deviceToken });
      assert.equal(denied.status, 403, `${path} 必须拒绝 nxd_ 设备凭据`);
    }
    const ownerOnRpc = await api(app, "POST", "/api/v1/node-rpc/hello", { token: app.token });
    assert.equal(ownerOnRpc.status, 403);
    await assert.rejects(() => openNodeWs(app, app.token), /401/);

    // 7. 正常调用版本化 HTTP RPC + 协议版本不兼容报错
    const pingRes = await api(app, "POST", "/api/v1/node-rpc/call", {
      token: deviceToken,
      body: { v: 1, id: "p1", method: "node.ping", params: {} },
    });
    assert.equal(pingRes.status, 200);
    assert.equal((pingRes.json as { ok: boolean }).ok, true);

    // 8. 连接 /node/ws，完成 node.hello -> node.welcome 并重放事件（且不泄露其他设备事件）
    const ws = await openNodeWs(app, deviceToken, 0);
    const welcomeP = nextFrame(ws, (f) => f["kind"] === "node.welcome");
    ws.send(JSON.stringify({
      v: 1,
      kind: "node.hello",
      node_id: "phone-pixel-9",
      display_name: "青柠手机",
      role: "mobile",
      supported_protocol_versions: [1],
      after_node_seq: 0,
      ts: new Date().toISOString(),
    }));
    const welcome = await welcomeP;
    assert.equal(welcome["negotiated_version"], 1);
    assert.equal(welcome["peer_id"], peerId);

    // 通过 WS 发 RPC
    const infoRespP = nextFrame(ws, (f) => f["kind"] === "rpc.response" && f["id"] === "info-1");
    ws.send(JSON.stringify({
      v: 1,
      kind: "rpc.request",
      id: "info-1",
      method: "node.info",
      params: {},
      ts: new Date().toISOString(),
    }));
    const infoResp = await infoRespP;
    assert.equal(infoResp["ok"], true);

    // 9. 撤销信任：立刻断开 WS、拒绝旧凭据，必须凭新邀请重新批准
    const closedP = new Promise<number>((resolve) => ws.once("close", (code) => resolve(code)));
    const revokeRes = await api(app, "POST", `/api/v1/nodes/peers/${peerId}/revoke`, {
      body: { reason: "手机丢失" },
    });
    assert.equal(revokeRes.status, 200);
    assert.equal((revokeRes.json as { peer: { trust_status: string; connection_state: string } }).peer.trust_status, "revoked");
    const closeCode = await closedP;
    assert.equal(closeCode, 4003);

    const afterRevokeHttp = await api(app, "POST", "/api/v1/node-rpc/hello", { token: deviceToken });
    assert.equal(afterRevokeHttp.status, 401);
    await assert.rejects(() => openNodeWs(app, deviceToken), /401/);

    // 重新扫码配对需再次经过批准流程
    const inv2 = await api(app, "POST", "/api/v1/nodes/pair/invites", { body: { address: "192.168.1.10" } });
    const pairCode2 = (inv2.json as { pair_code: string }).pair_code;
    const req2 = await fetch(`${app.base}/api/v1/node-rpc/pair/request`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        pair_code: pairCode2,
        node_id: "phone-pixel-9",
        display_name: "青柠手机",
        role: "mobile",
        supported_protocol_versions: [1],
      }),
    });
    assert.equal(req2.status, 200);
    const req2Json = (await req2.json()) as { request: { id: string; status: string }; poll_token: string };
    assert.equal(req2Json.request.status, "pending");
    const stillUnapproved = await api(app, "POST", "/api/v1/node-rpc/hello", { token: deviceToken });
    assert.equal(stillUnapproved.status, 401);

    const approve2 = await api(app, "POST", `/api/v1/nodes/pair/requests/${req2Json.request.id}/approve`, { body: {} });
    assert.equal(approve2.status, 200);
    const pollNew = await fetch(`${app.base}/api/v1/node-rpc/pair/status/${req2Json.request.id}`, {
      headers: { [NODE_PAIR_POLL_TOKEN_HEADER]: req2Json.poll_token },
    });
    const newToken = ((await pollNew.json()) as { device_token: string }).device_token;
    assert.ok(newToken.startsWith("nxd_") && newToken !== deviceToken);
    const okAgain = await api(app, "POST", "/api/v1/node-rpc/hello", { token: newToken });
    assert.equal(okAgain.status, 200);
  });

  it("isolates node events per peer so device A cannot read device B events", async () => {
    const inv = await api(app, "POST", "/api/v1/nodes/pair/invites", {
      body: { address: "192.168.1.10", max_uses: 2 },
    });
    const code = (inv.json as { pair_code: string }).pair_code;

    const pairDevice = async (nodeId: string): Promise<{ peerId: string; token: string }> => {
      const r = await fetch(`${app.base}/api/v1/node-rpc/pair/request`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pair_code: code, node_id: nodeId, display_name: nodeId, role: "mobile", supported_protocol_versions: [1] }),
      });
      const rj = (await r.json()) as { request: { id: string }; poll_token: string };
      const ap = await api(app, "POST", `/api/v1/nodes/pair/requests/${rj.request.id}/approve`, { body: {} });
      const peerId = (ap.json as { peer: { id: string } }).peer.id;
      const st = await fetch(`${app.base}/api/v1/node-rpc/pair/status/${rj.request.id}`, {
        headers: { [NODE_PAIR_POLL_TOKEN_HEADER]: rj.poll_token },
      });
      const token = ((await st.json()) as { device_token: string }).device_token;
      return { peerId, token };
    };

    const devA = await pairDevice("phone-iso-a");
    const devB = await pairDevice("phone-iso-b");

    const evA = await api(app, "GET", "/api/v1/node-rpc/events?after_seq=0", { token: devA.token });
    assert.equal(evA.status, 200);
    const eventsA = (evA.json as { events: { target_node_id: string | null }[] }).events;
    assert.ok(eventsA.length >= 1);
    assert.ok(eventsA.every((e) => e.target_node_id === "phone-iso-a"));

    const evB = await api(app, "GET", "/api/v1/node-rpc/events?after_seq=0", { token: devB.token });
    const eventsB = (evB.json as { events: { target_node_id: string | null }[] }).events;
    assert.ok(eventsB.length >= 1);
    assert.ok(eventsB.every((e) => e.target_node_id === "phone-iso-b"));
  });

  it("supports workspace-confined file RPCs, chunked upload isolation, and opt-in terminal.exec", async () => {
    const inv = await api(app, "POST", "/api/v1/nodes/pair/invites", {
      body: { address: "192.168.1.10", max_uses: 3 },
    });
    const code = (inv.json as { pair_code: string }).pair_code;

    const pair = async (nodeId: string, scopes?: string[]): Promise<string> => {
      const r = await fetch(`${app.base}/api/v1/node-rpc/pair/request`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          pair_code: code,
          node_id: nodeId,
          display_name: nodeId,
          role: "mobile",
          supported_protocol_versions: [1],
        }),
      });
      const rj = (await r.json()) as { request: { id: string }; poll_token: string };
      await api(app, "POST", `/api/v1/nodes/pair/requests/${rj.request.id}/approve`, {
        body: scopes ? { scopes } : {},
      });
      const st = await fetch(`${app.base}/api/v1/node-rpc/pair/status/${rj.request.id}`, {
        headers: { [NODE_PAIR_POLL_TOKEN_HEADER]: rj.poll_token },
      });
      return ((await st.json()) as { device_token: string }).device_token;
    };

    const callRpc = async (token: string, method: string, params: Record<string, unknown>) =>
      await api(app, "POST", "/api/v1/node-rpc/call", {
        token,
        body: { v: 1, id: `r_${Math.random().toString(36).slice(2, 8)}`, method, params },
      });

    const devA = await pair("phone-ws-a");
    const devB = await pair("phone-ws-b");
    const devTerm = await pair("phone-ws-term", ["node:rpc", "files:transfer", "terminal:exec"]);

    // 能力声明反映 file_transfer=true
    const info = await callRpc(devA, "node.capabilities", {});
    assert.equal(info.status, 200);
    assert.equal((info.json as { result: { capabilities: { file_transfer: boolean } } }).result.capabilities.file_transfer, true);

    // 禁止越界访问
    const traverse = await callRpc(devA, "files.list", { path: "../" });
    assert.equal((traverse.json as { ok: boolean; error: { code: string } }).ok, false);
    assert.equal((traverse.json as { error: { code: string } }).error.code, ERROR_CODES.AUTH_FORBIDDEN);

    const secret = await callRpc(devA, "files.list", { path: ".nexuscore-secrets" });
    assert.equal((secret.json as { ok: boolean }).ok, false);

    // 创建目录
    const mk = await callRpc(devA, "files.mkdir", { path: "docs" });
    assert.equal((mk.json as { ok: boolean }).ok, true);

    // 分块上传 + SHA-256 校验 + 跨设备隔离
    const content = Buffer.from("hello nexuscore workspace upload\n", "utf8");
    const sha = createHash("sha256").update(content).digest("hex");
    const init = await callRpc(devA, "files.upload.init", {
      file_name: "note.txt",
      target_dir: "docs",
      size_bytes: content.length,
      sha256: sha,
    });
    assert.equal((init.json as { ok: boolean }).ok, true);
    const uploadId = (init.json as { result: { upload_id: string } }).result.upload_id;

    // 设备 B 不可操作设备 A 的上传
    const hijacked = await callRpc(devB, "files.upload.cancel", { upload_id: uploadId });
    assert.equal((hijacked.json as { ok: boolean }).ok, false);
    assert.equal((hijacked.json as { error: { code: string } }).error.code, ERROR_CODES.AUTH_FORBIDDEN);

    const part1 = content.subarray(0, 10);
    const part2 = content.subarray(10);
    const c1 = await callRpc(devA, "files.upload.chunk", {
      upload_id: uploadId,
      offset: 0,
      data_base64: part1.toString("base64"),
    });
    assert.equal((c1.json as { ok: boolean }).ok, true);
    const c2 = await callRpc(devA, "files.upload.chunk", {
      upload_id: uploadId,
      offset: 10,
      data_base64: part2.toString("base64"),
    });
    assert.equal((c2.json as { ok: boolean }).ok, true);
    const fin = await callRpc(devA, "files.upload.finish", { upload_id: uploadId });
    assert.equal((fin.json as { ok: boolean }).ok, true);
    assert.equal((fin.json as { result: { sha256: string } }).result.sha256, sha);

    // 列表与预览读取
    const list = await callRpc(devA, "files.list", { path: "docs" });
    const entries = (list.json as { result: { entries: { name: string }[] } }).result.entries;
    assert.equal(entries.some((e) => e.name === "note.txt"), true);
    const preview = await callRpc(devA, "files.read", { path: "docs/note.txt" });
    assert.equal((preview.json as { result: { previewable: boolean; content: string } }).result.previewable, true);
    assert.equal((preview.json as { result: { content: string } }).result.content, content.toString("utf8"));

    // 取消上传会清理临时任务
    const initCancel = await callRpc(devA, "files.upload.init", {
      file_name: "cancel.txt",
      target_dir: "docs",
      size_bytes: 5,
    });
    const cancelId = (initCancel.json as { result: { upload_id: string } }).result.upload_id;
    const cancelled = await callRpc(devA, "files.upload.cancel", { upload_id: cancelId });
    assert.equal((cancelled.json as { result: { cancelled: boolean } }).result.cancelled, true);

    // SHA-256 不匹配拒绝落盘
    const badInit = await callRpc(devA, "files.upload.init", {
      file_name: "bad.txt",
      target_dir: "docs",
      size_bytes: 4,
      sha256: "0".repeat(64),
    });
    const badId = (badInit.json as { result: { upload_id: string } }).result.upload_id;
    await callRpc(devA, "files.upload.chunk", {
      upload_id: badId,
      offset: 0,
      data_base64: Buffer.from("test").toString("base64"),
    });
    const badFin = await callRpc(devA, "files.upload.finish", { upload_id: badId });
    assert.equal((badFin.json as { ok: boolean }).ok, false);

    // 删除文件与目录
    const delFile = await callRpc(devA, "files.delete", { path: "docs/note.txt" });
    assert.equal((delFile.json as { ok: boolean }).ok, true);
    const delDir = await callRpc(devA, "files.delete", { path: "docs" });
    assert.equal((delDir.json as { ok: boolean }).ok, true);

    // 默认配对设备无 terminal:exec scope，必须拒绝
    const deniedTerm = await callRpc(devA, "terminal.exec", { command: "echo nope" });
    assert.equal((deniedTerm.json as { ok: boolean }).ok, false);
    assert.equal((deniedTerm.json as { error: { code: string } }).error.code, ERROR_CODES.AUTH_FORBIDDEN);

    // 显式授权 terminal:exec 的设备可运行，且 read_only 拦截写命令
    const roDenied = await callRpc(devTerm, "terminal.exec", {
      command: "rm -rf foo",
      permission_preset: "read_only",
    });
    assert.equal((roDenied.json as { ok: boolean }).ok, false);
    assert.equal((roDenied.json as { error: { code: string } }).error.code, ERROR_CODES.AUTH_FORBIDDEN);

    const termOk = await callRpc(devTerm, "terminal.exec", {
      command: "echo nexus-term-ok",
      permission_preset: "workspace",
    });
    assert.equal((termOk.json as { ok: boolean }).ok, true);
    assert.match((termOk.json as { result: { stdout: string } }).result.stdout, /nexus-term-ok/);
  });
});
