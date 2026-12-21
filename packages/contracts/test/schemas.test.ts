import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ADAPTER_PROTOCOL_VERSION,
  API_VERSION,
  ERROR_CODES,
  ERROR_HTTP_STATUS,
  createSessionBodySchema,
  eventDataSchemas,
  eventsQuerySchema,
  patchSessionBodySchema,
  postMessageBodySchema,
  sessionViewSchema,
  usageSchema,
} from "../src/index.js";

describe("contracts", () => {
  it("exports frozen versions", () => {
    assert.equal(API_VERSION, "1.0.0");
    assert.equal(ADAPTER_PROTOCOL_VERSION, 1);
  });

  it("maps every error code to a status", () => {
    for (const code of Object.values(ERROR_CODES)) {
      assert.ok(code in ERROR_HTTP_STATUS);
    }
    assert.equal(ERROR_HTTP_STATUS[ERROR_CODES.SESSION_INTERRUPTED], null);
    assert.equal(ERROR_HTTP_STATUS[ERROR_CODES.HARNESS_BLOCKED], 403);
  });

  it("rejects an empty patch and an empty message", () => {
    assert.equal(patchSessionBodySchema.safeParse({}).success, false);
    assert.equal(postMessageBodySchema.safeParse({ text: "   " }).success, false);
    assert.equal(postMessageBodySchema.safeParse({ text: "hi" }).success, true);
  });

  it("requires harness on create and rejects unknown keys", () => {
    assert.equal(createSessionBodySchema.safeParse({}).success, false);
    assert.equal(
      createSessionBodySchema.safeParse({ harness: "mock", extra: 1 }).success,
      false,
    );
  });

  it("normalizes usage with nulls", () => {
    const parsed = usageSchema.parse({
      input_tokens: null,
      output_tokens: 3,
      cache_read_tokens: null,
      cache_write_tokens: null,
      reasoning_tokens: null,
      total_tokens: null,
      source: "unknown",
      final: true,
    });
    assert.equal(parsed.output_tokens, 3);
  });

  it("keeps every session field", () => {
    const keys = Object.keys(sessionViewSchema.shape);
    assert.deepEqual(keys.sort(), [
      "adapter_protocol_version",
      "archived_at",
      "created_at",
      "effort",
      "harness",
      "harness_locked",
      "harness_profile",
      "harness_session_id",
      "harness_slot",
      "id",
      "kind",
      "last_seq",
      "mission_id",
      "model",
      "permission_mode",
      "project_id",
      "status",
      "title",
      "updated_at",
      "workspace_path",
    ]);
  });

  it("covers the event type table", () => {
    assert.deepEqual(Object.keys(eventDataSchemas).sort(), [
      // v2 独立诊断事件提升为一等事件类型
      "adapter.unknown_event",
      "adapter.warning",
      // A7：审批事件进 v1 事件表
      "approval.decided",
      "approval.requested",
      "context.compacted",
      "harness.session",
      "item.reasoning.delta",
      "item.text.delta",
      "item.tool_call",
      "item.tool_result",
      // C16：会话里的记忆事件（读了什么、提取了什么、保存了什么）
      "memory.extracted",
      "memory.injected",
      "memory.saved",
      "model.replaced",
      "session.updated",
      "turn.completed",
      "turn.started",
      "usage",
      "user.message",
    ]);
  });

  it("clamps the events query", () => {
    assert.equal(eventsQuerySchema.safeParse({ after_seq: -1 }).success, false);
    assert.equal(eventsQuerySchema.safeParse({ limit: 1001 }).success, false);
    const parsed = eventsQuerySchema.parse({});
    assert.equal(parsed.after_seq, 0);
    assert.equal(parsed.limit, 500);
  });
});
