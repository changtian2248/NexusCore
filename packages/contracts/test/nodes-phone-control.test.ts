import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_PAIRED_DEVICE_SCOPES,
  DEFAULT_RECONNECT_POLICY,
  ERROR_CODES,
  ERROR_HTTP_STATUS,
  NODE_PROTOCOL_VERSION,
  PHONE_CONTROL_SESSION_STATUSES,
  PHONE_CONTROL_TERMINAL_STATUSES,
  addBlocklistRuleBodySchema,
  buildNodeConnectUri,
  computeReconnectDelayMs,
  evaluatePhoneAppAccess,
  filesListParamsSchema,
  filesUploadInitParamsSchema,
  formatNodeEndpoint,
  getPhoneControlStopPriority,
  isHardBannedFinancialApp,
  isValidNodeHost,
  isValidPhoneControlTransition,
  matchesBlocklistPattern,
  negotiateNodeProtocolVersion,
  nodeWsFrameSchema,
  parseNodeConnectUri,
  requiresExternalContentConfirm,
  shouldOverridePhoneControlStopSource,
  terminalExecParamsSchema,
} from "../src/index.js";

describe("nodes contract v1", () => {
  it("builds and parses QR pairing URIs cleanly and rejects invalid inputs", () => {
    const uri = buildNodeConnectUri({
      v: NODE_PROTOCOL_VERSION,
      node_id: "node-desktop-1",
      display_name: "青柠的电脑",
      role: "desktop",
      address: "192.168.1.25",
      port: 43110,
      tls: false,
      pair_code: "NXC-ABCD-EFGH-1234",
      expires_at: "2026-12-22T15:00:00.000Z",
    });
    assert.ok(uri.startsWith("nexuscore://pair?"));
    const parsed = parseNodeConnectUri(uri);
    assert.equal(parsed.node_id, "node-desktop-1");
    assert.equal(parsed.display_name, "青柠的电脑");
    assert.equal(parsed.address, "192.168.1.25");
    assert.equal(parsed.port, 43110);
    assert.equal(parsed.tls, false);
    assert.equal(parsed.pair_code, "NXC-ABCD-EFGH-1234");

    // IPv6 正常支持
    assert.equal(isValidNodeHost("::1"), true);
    assert.equal(isValidNodeHost("[fe80::1%eth0]"), true);
    assert.equal(formatNodeEndpoint("::1", 43110, true), "https://[::1]:43110");

    // 非法主机与 URI
    assert.equal(isValidNodeHost("http://192.168.1.2"), false);
    assert.equal(isValidNodeHost("user@host"), false);
    assert.equal(isValidNodeHost("host/path"), false);
    assert.throws(() => parseNodeConnectUri("https://example.com"));
    assert.throws(() => parseNodeConnectUri("nexuscore://pair?v=1&host=127.0.0.1&port=43110"));
    assert.throws(() =>
      parseNodeConnectUri(
        "nexuscore://pair?v=2&node_id=a&name=b&role=desktop&host=127.0.0.1&port=43110&tls=0&code=123456&exp=2026-12-22T00:00:00Z",
      ),
    );
  });

  it("negotiates highest common protocol version or null", () => {
    assert.equal(negotiateNodeProtocolVersion([1, 2], [1]), 1);
    assert.equal(negotiateNodeProtocolVersion([2, 3], [1]), null);
    assert.equal(negotiateNodeProtocolVersion([], [1]), null);
  });

  it("computes bounded exponential reconnect backoff", () => {
    const d0 = computeReconnectDelayMs(0, DEFAULT_RECONNECT_POLICY, 0.5);
    const d1 = computeReconnectDelayMs(1, DEFAULT_RECONNECT_POLICY, 0.5);
    const d20 = computeReconnectDelayMs(20, DEFAULT_RECONNECT_POLICY, 0.5);
    assert.equal(d0, 1000);
    assert.equal(d1, 2000);
    assert.equal(d20, DEFAULT_RECONNECT_POLICY.max_delay_ms);
  });

  it("validates versioned ws frames", () => {
    const ok = nodeWsFrameSchema.safeParse({
      v: 1,
      kind: "rpc.request",
      id: "req-1",
      method: "node.ping",
      params: {},
      ts: "2026-12-22T14:00:00.000Z",
    });
    assert.equal(ok.success, true);

    const badVersion = nodeWsFrameSchema.safeParse({
      v: 99,
      kind: "ping",
      ts: "2026-12-22T14:00:00.000Z",
    });
    assert.equal(badVersion.success, false);
  });

  it("keeps terminal:exec opt-in and validates workspace file & terminal RPC schemas", () => {
    assert.equal(DEFAULT_PAIRED_DEVICE_SCOPES.includes("terminal:exec"), false);
    assert.equal(filesListParamsSchema.safeParse({}).success, true);
    assert.equal(filesUploadInitParamsSchema.safeParse({ file_name: "note.txt", size_bytes: 12 }).success, true);
    assert.equal(filesUploadInitParamsSchema.safeParse({ file_name: "huge.bin", size_bytes: 200 * 1024 * 1024 }).success, false);
    assert.equal(terminalExecParamsSchema.safeParse({ command: "echo hi", permission_preset: "read_only" }).success, true);
    assert.equal(terminalExecParamsSchema.safeParse({ command: "" }).success, false);
  });
});

describe("phone control contract v1", () => {
  it("enforces task-level auth state machine and immutable terminal states", () => {
    assert.equal(isValidPhoneControlTransition("requested", "awaiting_auth"), true);
    assert.equal(isValidPhoneControlTransition("awaiting_auth", "authorized"), true);
    assert.equal(isValidPhoneControlTransition("authorized", "executing"), true);
    assert.equal(isValidPhoneControlTransition("executing", "awaiting_external_confirm"), true);
    assert.equal(isValidPhoneControlTransition("executing", "stopped"), true);
    assert.equal(isValidPhoneControlTransition("requested", "executing"), false);
    assert.equal(isValidPhoneControlTransition("awaiting_auth", "executing"), false);

    // 终止态不可复活成任何状态
    for (const term of PHONE_CONTROL_TERMINAL_STATUSES) {
      for (const next of PHONE_CONTROL_SESSION_STATUSES) {
        assert.equal(isValidPhoneControlTransition(term, next), false, `${term} -> ${next} 必须被禁止`);
      }
    }
  });

  it("hard-bans financial and payment apps and allows normal apps unless blocklisted", () => {
    // 已知金融/银行/钱包包名
    assert.equal(isHardBannedFinancialApp({ package_name: "com.eg.android.AlipayGphone" }).banned, true);
    assert.equal(isHardBannedFinancialApp({ package_name: "com.icbc" }).banned, true);
    assert.equal(isHardBannedFinancialApp({ package_name: "com.coinbase.android" }).banned, true);
    // 关键词及应用名称
    assert.equal(isHardBannedFinancialApp({ package_name: "com.example.mybank" }).banned, false);
    assert.equal(isHardBannedFinancialApp({ package_name: "com.example.bank.app" }).banned, true);
    assert.equal(isHardBannedFinancialApp({ package_name: "com.foo.bar", app_label: "某某手机银行" }).banned, true);
    // 聊天应用本体不误伤，但其支付组件硬禁
    assert.equal(isHardBannedFinancialApp({ package_name: "com.tencent.mm", app_label: "微信" }).banned, false);
    assert.equal(
      isHardBannedFinancialApp({
        package_name: "com.tencent.mm",
        component_name: "com.tencent.mm.plugin.wallet.balance.ui.WalletBalanceManagerUI",
      }).banned,
      true,
    );
    // 正常应用不误伤
    assert.equal(isHardBannedFinancialApp({ package_name: "com.nexuscore.mobile", app_label: "NexusCore" }).banned, false);
    assert.equal(isHardBannedFinancialApp({ package_name: "com.android.settings", app_label: "设置" }).banned, false);
    assert.equal(isHardBannedFinancialApp({ package_name: "com.example.display", app_label: "显示器工具" }).banned, false);

    // 用户禁用名单（精确 + 通配）
    assert.equal(matchesBlocklistPattern("com.demo.social.lite", "com.demo.social.*"), true);
    assert.equal(matchesBlocklistPattern("com.demo.social", "com.demo.social.*"), true);
    assert.equal(matchesBlocklistPattern("com.demo.other", "com.demo.social.*"), false);

    const hardRes = evaluatePhoneAppAccess({ package_name: "com.eg.android.AlipayGphone" }, []);
    assert.equal(hardRes.allowed, false);
    assert.equal(hardRes.hard_banned, true);
    assert.equal(hardRes.reject_reason, "financial_payment_hard_banned");

    const userRes = evaluatePhoneAppAccess({ package_name: "com.secret.notes" }, ["com.secret.*"]);
    assert.equal(userRes.allowed, false);
    assert.equal(userRes.blocklisted, true);
    assert.equal(userRes.reject_reason, "blocklisted_app");

    // 禁止通过 effect=allow 绕过
    assert.equal(addBlocklistRuleBodySchema.safeParse({ package_pattern: "com.eg.android.AlipayGphone", effect: "allow" }).success, false);
  });

  it("marks external content actions as requiring separate confirmation", () => {
    assert.equal(requiresExternalContentConfirm("send_message"), true);
    assert.equal(requiresExternalContentConfirm("post_content"), true);
    assert.equal(requiresExternalContentConfirm("tap"), false);
    assert.equal(requiresExternalContentConfirm("launch_app"), false);
  });

  it("orders stop sources so overlay stop button and emergency stop take priority", () => {
    assert.ok(getPhoneControlStopPriority("emergency_stop") > getPhoneControlStopPriority("overlay_stop_button"));
    assert.ok(getPhoneControlStopPriority("overlay_stop_button") > getPhoneControlStopPriority("overlay_permission_revoked"));
    assert.ok(getPhoneControlStopPriority("overlay_permission_revoked") > getPhoneControlStopPriority("remote_stop"));
    assert.ok(getPhoneControlStopPriority("user_in_app_stop") > getPhoneControlStopPriority("remote_stop"));
    assert.ok(getPhoneControlStopPriority("remote_stop") > getPhoneControlStopPriority("agent_completed"));
    assert.equal(shouldOverridePhoneControlStopSource("agent_completed", "overlay_stop_button"), true);
    assert.equal(shouldOverridePhoneControlStopSource("remote_stop", "overlay_stop_button"), true);
    assert.equal(shouldOverridePhoneControlStopSource("overlay_stop_button", "remote_stop"), false);
    assert.equal(shouldOverridePhoneControlStopSource("overlay_stop_button", "agent_completed"), false);
  });

  it("maps all new node and phone-control error codes to HTTP statuses", () => {
    for (const [key, code] of Object.entries(ERROR_CODES)) {
      if (key.startsWith("NODE_") || key.startsWith("PHONE_CONTROL_")) {
        assert.ok(code in ERROR_HTTP_STATUS, `缺少 ${code} 的 HTTP 状态映射`);
        assert.equal(typeof ERROR_HTTP_STATUS[code], "number");
      }
    }
  });
});
