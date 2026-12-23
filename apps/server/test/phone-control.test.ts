import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ERROR_CODES, NODE_PAIR_POLL_TOKEN_HEADER } from "@nexuscore/contracts";
import { WebSocket } from "ws";
import { api, boot, errorCode, type TestApp } from "./support.js";

async function pairPhone(app: TestApp, nodeId: string): Promise<{ peerId: string; deviceToken: string; ws: WebSocket }> {
  const inv = await api(app, "POST", "/api/v1/nodes/pair/invites", { body: { address: "127.0.0.1" } });
  const code = (inv.json as { pair_code: string }).pair_code;
  const req = await fetch(`${app.base}/api/v1/node-rpc/pair/request`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      pair_code: code,
      node_id: nodeId,
      display_name: "测试手机",
      role: "mobile",
      capabilities: { rpc_v1: true, events_replay: true, phone_control_bridge: true },
      supported_protocol_versions: [1],
    }),
  });
  const reqJson = (await req.json()) as { request: { id: string }; poll_token: string };
  const ap = await api(app, "POST", `/api/v1/nodes/pair/requests/${reqJson.request.id}/approve`, { body: {} });
  const peerId = (ap.json as { peer: { id: string } }).peer.id;
  const st = await fetch(`${app.base}/api/v1/node-rpc/pair/status/${reqJson.request.id}`, {
    headers: { [NODE_PAIR_POLL_TOKEN_HEADER]: reqJson.poll_token },
  });
  const deviceToken = ((await st.json()) as { device_token: string }).device_token;

  const ws = new WebSocket(`${app.base.replace("http", "ws")}/node/ws`, {
    headers: { authorization: `Bearer ${deviceToken}` },
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  const welcomed = new Promise<void>((resolve) => {
    ws.on("message", (raw) => {
      const f = JSON.parse(String(raw)) as { kind?: string };
      if (f.kind === "node.welcome") resolve();
    });
  });
  ws.send(JSON.stringify({
    v: 1,
    kind: "node.hello",
    node_id: nodeId,
    display_name: "测试手机",
    role: "mobile",
    supported_protocol_versions: [1],
    after_node_seq: 0,
    ts: new Date().toISOString(),
  }));
  await welcomed;
  return { peerId, deviceToken, ws };
}

describe("phone control authorization skeleton v1", () => {
  let app: TestApp;
  let peerId: string;
  let deviceToken: string;
  let ws: WebSocket;

  before(async () => {
    app = await boot();
    const paired = await pairPhone(app, "phone-ctrl-1");
    peerId = paired.peerId;
    deviceToken = paired.deviceToken;
    ws = paired.ws;
  });

  after(async () => {
    ws.close();
    await app.close();
  });

  it("refuses actions before in-app approval (even with full_access harness preset) and enforces overlay gate", async () => {
    const created = await api(app, "POST", "/api/v1/phone-control/sessions", {
      body: {
        peer_id: peerId,
        task_id: "task-unauth-1",
        purpose: "验证未授权拦截",
        harness_permission_preset: "full_access",
      },
    });
    assert.equal(created.status, 200);
    const session = (created.json as { session: { id: string; status: string; version: number; auth_request_hash: string } }).session;
    assert.equal(session.status, "awaiting_auth");

    // 未批准前直接提交动作被拒
    const blocked = await api(app, "POST", `/api/v1/phone-control/sessions/${session.id}/actions`, {
      body: { kind: "tap", target_package: "com.android.settings", params: { x: 100, y: 200 } },
    });
    assert.equal(blocked.status, 403);
    assert.equal(errorCode(blocked.json), ERROR_CODES.PHONE_CONTROL_NOT_AUTHORIZED);

    // 摘要不匹配被拒
    const mismatch = await api(app, "POST", `/api/v1/phone-control/sessions/${session.id}/auth`, {
      body: {
        decision: "approve",
        auth_request_hash: "deadbeef",
        version: session.version,
        overlay_permission: "granted",
        overlay_visible: true,
      },
    });
    assert.equal(mismatch.status, 409);
    assert.equal(errorCode(mismatch.json), ERROR_CODES.PHONE_CONTROL_AUTH_MISMATCH);

    // 无悬浮窗权限或不可见禁止进入 authorized
    const noOverlay = await api(app, "POST", `/api/v1/phone-control/sessions/${session.id}/auth`, {
      body: {
        decision: "approve",
        auth_request_hash: session.auth_request_hash,
        version: session.version,
        overlay_permission: "denied",
        overlay_visible: false,
      },
    });
    assert.equal(noOverlay.status, 409);
    assert.equal(errorCode(noOverlay.json), ERROR_CODES.PHONE_CONTROL_OVERLAY_REQUIRED);

    // 拒绝后进入终止态
    const denied = await api(app, "POST", `/api/v1/phone-control/sessions/${session.id}/auth`, {
      body: {
        decision: "deny",
        auth_request_hash: session.auth_request_hash,
        version: session.version,
        reason: "暂不允许",
      },
    });
    assert.equal(denied.status, 200);
    assert.equal((denied.json as { session: { status: string } }).session.status, "denied");
  });

  it("enforces hard-banned financial apps, user blocklist, external confirm, bridge gate, and overlay stop semantics", async () => {
    // 1. 申请新任务授权并在手机端开启悬浮窗后批准
    const created = await api(app, "POST", "/api/v1/phone-control/sessions", {
      body: { peer_id: peerId, task_id: "task-active-1", purpose: "执行授权内演示操作" },
    });
    const session = (created.json as { session: { id: string; version: number; auth_request_hash: string } }).session;

    const authOk = await api(app, "POST", `/api/v1/phone-control/sessions/${session.id}/auth`, {
      body: {
        decision: "approve",
        auth_request_hash: session.auth_request_hash,
        version: session.version,
        overlay_permission: "granted",
        overlay_visible: true,
      },
    });
    assert.equal(authOk.status, 200);
    assert.equal((authOk.json as { session: { status: string } }).session.status, "authorized");

    // 2. 金融/支付硬禁：支付宝、微信钱包组件均被硬拒
    const alipay = await api(app, "POST", `/api/v1/phone-control/sessions/${session.id}/actions`, {
      body: { kind: "launch_app", target_package: "com.eg.android.AlipayGphone", target_app_label: "支付宝" },
    });
    assert.equal(alipay.status, 403);
    assert.equal(errorCode(alipay.json), ERROR_CODES.PHONE_CONTROL_FINANCIAL_HARD_BANNED);

    const wxWallet = await api(app, "POST", `/api/v1/phone-control/sessions/${session.id}/actions`, {
      body: {
        kind: "tap",
        target_package: "com.tencent.mm",
        target_component: "com.tencent.mm.plugin.wallet.ui.WalletUI",
      },
    });
    assert.equal(wxWallet.status, 403);
    assert.equal(errorCode(wxWallet.json), ERROR_CODES.PHONE_CONTROL_FINANCIAL_HARD_BANNED);

    // 3. 用户禁用名单：添加 -> 拒绝 -> 移除后核对状态（金融应用即使移除也仍硬禁）
    const addRule = await api(app, "POST", "/api/v1/phone-control/blocklist", {
      body: { package_pattern: "com.private.notes.*", app_label: "私密笔记" },
    });
    assert.equal(addRule.status, 200);
    const blockedNote = await api(app, "POST", `/api/v1/phone-control/sessions/${session.id}/actions`, {
      body: { kind: "launch_app", target_package: "com.private.notes.pro" },
    });
    assert.equal(blockedNote.status, 403);
    assert.equal(errorCode(blockedNote.json), ERROR_CODES.PHONE_CONTROL_APP_BLOCKLISTED);

    const rmHard = await api(app, "DELETE", "/api/v1/phone-control/blocklist/com.eg.android.AlipayGphone");
    assert.equal((rmHard.json as { still_hard_banned: boolean }).still_hard_banned, true);

    // 4. Shizuku/ADB 系统桥未连接时拒绝系统级操作
    const shellNoBridge = await api(app, "POST", `/api/v1/phone-control/sessions/${session.id}/actions`, {
      body: { kind: "system_shell", params: { cmd: "id" } },
    });
    assert.equal(shellNoBridge.status, 409);
    assert.equal(errorCode(shellNoBridge.json), ERROR_CODES.PHONE_CONTROL_BRIDGE_UNAVAILABLE);

    // 手机上报桥已连接后，具备 shell_exec 则放行（但冻结仍因不支持被拒）
    const bridgeUp = await api(app, "POST", "/api/v1/node-rpc/call", {
      token: deviceToken,
      body: {
        v: 1,
        method: "phone_control.bridge_state",
        params: {
          mode: "shizuku",
          state: "connected",
          capabilities: ["shell_exec", "list_processes"],
          unsupported_capabilities: ["freeze_app"],
        },
      },
    });
    assert.equal(bridgeUp.status, 200);

    const freezeUnsupported = await api(app, "POST", `/api/v1/phone-control/sessions/${session.id}/actions`, {
      body: { kind: "app_freeze", target_package: "com.example.tool" },
    });
    assert.equal(freezeUnsupported.status, 409);
    assert.equal(errorCode(freezeUnsupported.json), ERROR_CODES.PHONE_CONTROL_BRIDGE_UNAVAILABLE);

    // 5. 对外发送聊天消息必须单独二次确认
    const sendMsg = await api(app, "POST", `/api/v1/phone-control/sessions/${session.id}/actions`, {
      body: { kind: "send_message", target_package: "com.tencent.mm", params: { to: "朋友", text: "你好" } },
    });
    assert.equal(sendMsg.status, 200);
    const sendAction = (sendMsg.json as { action: { id: string; status: string; requires_external_confirm: boolean }; forwarded: boolean }).action;
    assert.equal(sendAction.requires_external_confirm, true);
    assert.equal(sendAction.status, "awaiting_external_confirm");
    assert.equal((sendMsg.json as { forwarded: boolean }).forwarded, false);

    // 6. 手机悬浮窗“×”停止按钮通过 /node/ws RPC 立即终止并取消未执行队列
    const stopRespP = new Promise<Record<string, unknown>>((resolve) => {
      ws.on("message", (raw) => {
        const f = JSON.parse(String(raw)) as Record<string, unknown>;
        if (f["kind"] === "rpc.response" && f["id"] === "ov-stop-1") resolve(f);
      });
    });
    ws.send(JSON.stringify({
      v: 1,
      kind: "rpc.request",
      id: "ov-stop-1",
      method: "phone_control.stop",
      params: { session_id: session.id, stop_source: "overlay_stop_button", reason: "用户点击悬浮窗 × 强停" },
      ts: new Date().toISOString(),
    }));
    const stopResp = await stopRespP;
    assert.equal(stopResp["ok"], true);
    const stoppedSession = (stopResp["result"] as { session: { status: string; stop_source: string; cancelled_action_count: number } }).session;
    assert.equal(stoppedSession.status, "stopped");
    assert.equal(stoppedSession.stop_source, "overlay_stop_button");
    assert.ok(stoppedSession.cancelled_action_count >= 1);

    // 待发送消息已被取消，且后续任何动作均被拒绝
    const actionsAfter = await api(app, "GET", `/api/v1/phone-control/sessions/${session.id}/actions`);
    const cancelledSend = (actionsAfter.json as { actions: { id: string; status: string }[] }).actions.find((a) => a.id === sendAction.id);
    assert.equal(cancelledSend?.status, "cancelled");

    const afterStopAction = await api(app, "POST", `/api/v1/phone-control/sessions/${session.id}/actions`, {
      body: { kind: "tap", target_package: "com.android.settings" },
    });
    assert.equal(afterStopAction.status, 409);
    assert.equal(errorCode(afterStopAction.json), ERROR_CODES.PHONE_CONTROL_STOPPED);

    // 审计日志完整包含必记字段
    const auditRes = await api(app, "GET", `/api/v1/phone-control/audit?task_id=task-active-1`);
    assert.equal(auditRes.status, 200);
    const entry = (auditRes.json as { entries: { task_id: string; stop_source: string; auth_outcome: string; started_at: string; ended_at: string }[] }).entries[0]!;
    assert.equal(entry.task_id, "task-active-1");
    assert.equal(entry.auth_outcome, "approved");
    assert.equal(entry.stop_source, "overlay_stop_button");
    assert.ok(entry.started_at && entry.ended_at);
  });

  it("interrupts active sessions when overlay permission is revoked or emergency stop engages", async () => {
    // 场景 A：运行中撤销悬浮窗权限 → 立即中断
    const c1 = await api(app, "POST", "/api/v1/phone-control/sessions", {
      body: { peer_id: peerId, task_id: "task-ov-revoke", purpose: "悬浮窗撤销测试" },
    });
    const s1 = (c1.json as { session: { id: string; version: number; auth_request_hash: string } }).session;
    await api(app, "POST", `/api/v1/phone-control/sessions/${s1.id}/auth`, {
      body: { decision: "approve", auth_request_hash: s1.auth_request_hash, version: s1.version, overlay_permission: "granted", overlay_visible: true },
    });
    const ovRevoke = await api(app, "POST", "/api/v1/node-rpc/call", {
      token: deviceToken,
      body: {
        v: 1,
        method: "phone_control.overlay_state",
        params: { permission: "denied", visible: false, reason: "系统设置关闭悬浮窗" },
      },
    });
    assert.equal(ovRevoke.status, 200);
    const s1After = await api(app, "GET", `/api/v1/phone-control/sessions/${s1.id}`);
    assert.equal((s1After.json as { session: { status: string; stop_source: string } }).session.status, "interrupted");
    assert.equal((s1After.json as { session: { stop_source: string } }).session.stop_source, "overlay_permission_revoked");

    // 场景 B：全局紧急停止立即停止活跃操控会话并阻止新建
    const c2 = await api(app, "POST", "/api/v1/phone-control/sessions", {
      body: { peer_id: peerId, task_id: "task-estop", purpose: "紧急停止测试" },
    });
    const s2 = (c2.json as { session: { id: string; version: number; auth_request_hash: string } }).session;
    await api(app, "POST", `/api/v1/phone-control/sessions/${s2.id}/auth`, {
      body: { decision: "approve", auth_request_hash: s2.auth_request_hash, version: s2.version, overlay_permission: "granted", overlay_visible: true },
    });
    await api(app, "POST", "/api/v1/security/emergency-stop/engage", { body: { reason: "紧急演练" } });
    const s2After = await api(app, "GET", `/api/v1/phone-control/sessions/${s2.id}`);
    assert.equal((s2After.json as { session: { status: string; stop_source: string } }).session.status, "stopped");
    assert.equal((s2After.json as { session: { stop_source: string } }).session.stop_source, "emergency_stop");

    const blockedNew = await api(app, "POST", "/api/v1/phone-control/sessions", {
      body: { peer_id: peerId, task_id: "task-blocked-by-estop", purpose: "应被拒" },
    });
    assert.equal(blockedNew.status, 409);
    assert.equal(errorCode(blockedNew.json), ERROR_CODES.RUNTIME_EMERGENCY_STOP);

    await api(app, "POST", "/api/v1/security/emergency-stop/release", {});
  });

  it("revoking peer trust immediately stops any active phone control session", async () => {
    const temp = await pairPhone(app, "phone-ctrl-revoke");
    try {
      const created = await api(app, "POST", "/api/v1/phone-control/sessions", {
        body: { peer_id: temp.peerId, task_id: "task-revoke-stop", purpose: "撤销信任联动停止测试" },
      });
      const s = (created.json as { session: { id: string; version: number; auth_request_hash: string } }).session;
      await api(app, "POST", `/api/v1/phone-control/sessions/${s.id}/auth`, {
        body: { decision: "approve", auth_request_hash: s.auth_request_hash, version: s.version, overlay_permission: "granted", overlay_visible: true },
      });
      await api(app, "POST", `/api/v1/nodes/peers/${temp.peerId}/revoke`, { body: { reason: "撤销信任" } });
      const after = await api(app, "GET", `/api/v1/phone-control/sessions/${s.id}`);
      assert.equal((after.json as { session: { status: string; stop_source: string } }).session.status, "stopped");
      assert.equal((after.json as { session: { stop_source: string } }).session.stop_source, "peer_trust_revoked");
    } finally {
      temp.ws.close();
    }
  });

  it("enforces stop-source priority override (overlay × beats remote_stop/agent_completed) and records full audit trail", async () => {
    // 恢复手机端最新上报的悬浮窗状态（上一测试已将其置为 denied/false）
    const ovRestore = await api(app, "POST", "/api/v1/node-rpc/call", {
      token: deviceToken,
      body: {
        v: 1,
        method: "phone_control.overlay_state",
        params: { permission: "granted", visible: true, showing_stop_button: true },
      },
    });
    assert.equal(ovRestore.status, 200);

    const created = await api(app, "POST", "/api/v1/phone-control/sessions", {
      body: { peer_id: peerId, task_id: "task-priority-1", purpose: "强停优先级与审计完整性验证" },
    });
    const s = (created.json as { session: { id: string; version: number; auth_request_hash: string } }).session;
    await api(app, "POST", `/api/v1/phone-control/sessions/${s.id}/auth`, {
      body: {
        decision: "approve",
        auth_request_hash: s.auth_request_hash,
        version: s.version,
        overlay_permission: "granted",
        overlay_visible: true,
      },
    });

    // 先触发低优先级 bridge_unavailable 拒绝，再提交普通动作，再提交对外发送，最后模拟 agent_completed
    const shellBlocked = await api(app, "POST", `/api/v1/phone-control/sessions/${s.id}/actions`, {
      body: { kind: "app_freeze", target_package: "com.example.tool" },
    });
    assert.equal(shellBlocked.status, 409);

    const tapRes = await api(app, "POST", `/api/v1/phone-control/sessions/${s.id}/actions`, {
      body: { kind: "tap", target_package: "com.android.settings", params: { x: 1, y: 2 } },
    });
    assert.equal(tapRes.status, 200);
    const tapActionId = (tapRes.json as { action: { id: string } }).action.id;

    // Agent 声明完成（低优先级 10）
    const completed = await api(app, "POST", `/api/v1/phone-control/sessions/${s.id}/complete`, {
      body: { summary: "Agent 自报完成" },
    });
    assert.equal(completed.status, 200);
    assert.equal((completed.json as { session: { status: string; stop_source: string } }).session.status, "completed");

    // 迟到的手机端悬浮窗“×”强停（高优先级 95）仍覆盖记录 stop_source 并转为 stopped（绝不复活为活跃态）
    const ovStop = await api(app, "POST", "/api/v1/node-rpc/call", {
      token: deviceToken,
      body: {
        v: 1,
        method: "phone_control.stop",
        params: { session_id: s.id, stop_source: "overlay_stop_button", reason: "用户点悬浮窗强停" },
      },
    });
    assert.equal(ovStop.status, 200);
    const overridden = (ovStop.json as { result: { session: { status: string; stop_source: string; stop_reason: string } } }).result.session;
    assert.equal(overridden.status, "stopped");
    assert.equal(overridden.stop_source, "overlay_stop_button");
    assert.ok(overridden.stop_reason.includes("agent_completed"));

    // 再次迟到更低优先级的 remote_stop 不能覆盖 overlay_stop_button
    const lowerRetry = await api(app, "POST", `/api/v1/phone-control/sessions/${s.id}/stop`, {
      body: { stop_source: "remote_stop", reason: "远端迟到停止" },
    });
    assert.equal(lowerRetry.status, 200);
    assert.equal((lowerRetry.json as { session: { stop_source: string } }).session.stop_source, "overlay_stop_button");

    // 迟到的动作结果不覆盖状态并留存审计
    const lateRes = await api(app, "POST", "/api/v1/node-rpc/call", {
      token: deviceToken,
      body: {
        v: 1,
        method: "phone_control.action_result",
        params: { session_id: s.id, action_id: tapActionId, status: "succeeded" },
      },
    });
    assert.equal(lateRes.status, 200);
    assert.equal((lateRes.json as { result: { action: { status: string } } }).result.action.status, "cancelled");

    // 会话审计过滤与统一安全审计事件轨迹齐全
    const filteredAudit = await api(app, "GET", `/api/v1/phone-control/audit?session_id=${s.id}&stop_source=overlay_stop_button`);
    assert.equal(filteredAudit.status, 200);
    assert.equal((filteredAudit.json as { entries: unknown[] }).entries.length, 1);

    const eventsRes = await api(app, "GET", `/api/v1/phone-control/audit/${s.id}/events`);
    assert.equal(eventsRes.status, 200);
    const actions = (eventsRes.json as { events: { action: string }[] }).events.map((e) => e.action);
    assert.ok(actions.includes("phone_control.auth.requested"));
    assert.ok(actions.includes("phone_control.auth.decided"));
    assert.ok(actions.includes("phone_control.action.capability_not_supported"));
    assert.ok(actions.includes("phone_control.action.submitted"));
    assert.ok(actions.includes("phone_control.completed"));
    assert.ok(actions.includes("phone_control.stop.priority_override"));
    assert.ok(actions.includes("phone_control.action.late_result_ignored"));
  });
});
