import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  authMethodSchema,
  eventDataSchemasV2Additions,
  executorInstanceSchema,
  harnessErrorSchema,
  modelCatalogEntrySchema,
  sessionIdentitySchema,
  type Capability,
  type ExecutorInstance,
} from "../src/contract-v2.js";
import { eventDataSchemas } from "../src/events.js";

/** 契约 v2 草案的形状测试：关键不变量能表达、坏形状进不来。 */

const base: ExecutorInstance = {
  id: "inst-1",
  name: "DSH K2 官方",
  harness: "dsh",
  slot: "k2",
  provider_id: "deepseek-official",
  credential_ref: "cred-1",
  profile: null,
  defaults: { model: null, effort: null, permission_preset: null },
  quota_pool_id: null,
  enabled: true,
  home: { mode: "managed" },
  origin: "user",
  created_at: "2026-12-20T00:00:00Z",
  updated_at: "2026-12-20T00:00:00Z",
};

describe("contract v2 draft", () => {
  it("同槽多供应商实例并存，唯一性只在 id", () => {
    const second = { ...base, id: "inst-2", name: "DSH K2 中转", provider_id: "relay-a" };
    assert.ok(executorInstanceSchema.safeParse(base).success);
    assert.ok(executorInstanceSchema.safeParse(second).success);
    assert.equal(second.slot, base.slot);
  });

  it("实例里塞明文凭据字段会被 strict 拒", () => {
    assert.equal(
      executorInstanceSchema.safeParse({ ...base, api_key: "sk-whatever" }).success,
      false,
    );
  });

  it("unsupported 必须带原因，unknown 必须带解锁条件", () => {
    const u: Capability<string[]> = {
      state: "unsupported",
      reason: "agy 不吃 env 凭据（A2 探针）",
      alternative: "Google 账号 OAuth",
    };
    const k: Capability<string[]> = { state: "unknown", unlock: "A19 真实账号" };
    assert.equal(u.state, "unsupported");
    assert.equal(k.state, "unknown");
    // @ts-expect-error unsupported 不能不写原因
    const bad: Capability<string[]> = { state: "unsupported" };
    void bad;
  });

  it("错误分类覆盖 A2 税目，basis 记判据来源", () => {
    const ok = harnessErrorSchema.safeParse({
      class: "not_logged_in",
      message: "agy 弹了 OAuth 链接",
      hint: "去设置里登录",
      retryable: false,
      basis: "stderr_text",
      raw_excerpt: null,
    });
    assert.ok(ok.success);
    assert.equal(
      harnessErrorSchema.safeParse({
        class: "HARNESS_EXEC_FAILED",
        message: "x",
        hint: null,
        retryable: false,
        basis: "exit_code",
        raw_excerpt: null,
      }).success,
      false,
    );
  });

  it("新增事件：原生会话被换、模型被换、未知事件都有位置", () => {
    assert.ok(
      eventDataSchemasV2Additions["harness.session_replaced"].safeParse({
        previous_id: "a",
        new_id: "b",
        reason: "resume_failed",
      }).success,
    );
    assert.ok(
      eventDataSchemasV2Additions["model.replaced"].safeParse({
        requested: "m1",
        actual: "m2",
        reason: null,
      }).success,
    );
    assert.ok(
      eventDataSchemasV2Additions["adapter.unknown_event"].safeParse({
        native_type: "weird",
        excerpt: "{}",
      }).success,
    );
    assert.strictEqual(eventDataSchemas["context.compacted"], eventDataSchemasV2Additions["context.compacted"]);
    assert.strictEqual(eventDataSchemas["model.replaced"], eventDataSchemasV2Additions["model.replaced"]);
    assert.strictEqual(eventDataSchemas["adapter.unknown_event"], eventDataSchemasV2Additions["adapter.unknown_event"]);
  });

  it("父会话兼任 lead 是同一个会话，不是新会话", () => {
    const lead = sessionIdentitySchema.parse({
      session_id: "s1",
      kind: "user_chat",
      instance_id: "inst-1",
      project_id: null,
      team_id: "t1",
      mission_id: "m1",
      member_id: null,
      mission_role: "lead",
      parent_session_id: null,
    });
    assert.equal(lead.kind, "user_chat");
    assert.equal(lead.mission_role, "lead");
  });

  it("模型目录条目带来源和这家真接受的 effort", () => {
    assert.ok(
      modelCatalogEntrySchema.safeParse({
        id: "x",
        label: "x",
        source: "user_entered",
        context_tokens: null,
        max_output_tokens: null,
        multimodal: null,
        efforts: ["low", "medium", "high", "xhigh", "max"],
      }).success,
    );
    assert.ok(
      authMethodSchema.safeParse({
        id: "oauth",
        kind: "official_oauth",
        label: "Google 登录",
        evidence: "probed",
        probe: { argv: ["agy", "models"], timeout_ms: 10000 },
        login_argv: ["agy"],
        logout_argv: null,
      }).success,
    );
  });
});
