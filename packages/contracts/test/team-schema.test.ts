import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ERROR_CODES,
  ERROR_HTTP_STATUS,
  TEAM_ATTEMPT_STATUSES,
  TEAM_EVENT_TYPES,
  TEAM_MEMBER_STATUSES,
  TEAM_TASK_STATUSES,
  createTeamBodySchema,
  patchTeamMemberBodySchema,
  patchTeamTaskBodySchema,
  sendTeamMessageBodySchema,
  teamAttemptSchema,
  teamDeliverySchema,
  teamEventSchema,
  teamEventsQuerySchema,
  teamMemberSchema,
  teamMessageSchema,
  teamSchema,
  teamTaskSchema,
} from "../src/index.js";

const memberSpec = { name: "lead", harness_id: "mock" };

describe("team contracts", () => {
  it("freezes the team constant sets", () => {
    assert.equal(TEAM_EVENT_TYPES.length, 46);
    assert.ok(TEAM_EVENT_TYPES.includes("team.identity_issued"));
    assert.ok(TEAM_EVENT_TYPES.includes("team.identity_rotated"));
    assert.ok(TEAM_EVENT_TYPES.includes("team.identity_revoked"));
    assert.ok(TEAM_EVENT_TYPES.includes("delivery.failed"));
    assert.ok(TEAM_EVENT_TYPES.includes("team.budget"));
    assert.ok(TEAM_EVENT_TYPES.includes("isolation.merged"));
    assert.ok(TEAM_EVENT_TYPES.includes("mailbox.repaired"));
    for (const status of ["review", "blocked", "cancelled", "waiting"]) {
      assert.ok(TEAM_TASK_STATUSES.includes(status as never));
    }
    for (const status of ["waiting_approval", "waiting_message", "unavailable"]) {
      assert.ok(TEAM_MEMBER_STATUSES.includes(status as never));
    }
    for (const status of ["starting", "interrupted", "unknown"]) {
      assert.ok(TEAM_ATTEMPT_STATUSES.includes(status as never));
    }
  });

  it("maps every team error code to a status", () => {
    const teamCodes = Object.entries(ERROR_CODES).filter(([key]) => key.startsWith("TEAM_"));
    assert.equal(teamCodes.length, 12);
    for (const [, code] of teamCodes) {
      assert.ok(code in ERROR_HTTP_STATUS);
    }
    assert.equal(ERROR_HTTP_STATUS[ERROR_CODES.TEAM_TIMEOUT], null);
    assert.equal(ERROR_HTTP_STATUS[ERROR_CODES.TEAM_PARENT_MISMATCH], 403);
    assert.equal(ERROR_HTTP_STATUS[ERROR_CODES.TEAM_ALREADY_ACTIVE], 409);
  });

  it("validates the create team body", () => {
    assert.equal(
      createTeamBodySchema.safeParse({ name: "t", parent_session_id: "s1", lead: memberSpec })
        .success,
      true,
    );
    assert.equal(
      createTeamBodySchema.safeParse({ name: "t", parent_session_id: "s1" }).success,
      false,
    );
    assert.equal(
      createTeamBodySchema.safeParse({
        name: "t",
        parent_session_id: "s1",
        lead: memberSpec,
        members: Array.from({ length: 17 }, () => memberSpec),
      }).success,
      false,
    );
    assert.equal(
      createTeamBodySchema.safeParse({
        name: "t",
        parent_session_id: "s1",
        lead: memberSpec,
        extra: 1,
      }).success,
      false,
    );
  });

  it("rejects empty patches", () => {
    assert.equal(patchTeamMemberBodySchema.safeParse({}).success, false);
    assert.equal(patchTeamMemberBodySchema.safeParse({ model: "gpt" }).success, true);
    assert.equal(patchTeamTaskBodySchema.safeParse({}).success, false);
    assert.equal(patchTeamTaskBodySchema.safeParse({ priority: 5 }).success, true);
  });

  it("checks dm / broadcast recipients", () => {
    const base = { from_member_id: "m1", body: "hi" };
    assert.equal(
      sendTeamMessageBodySchema.safeParse({ ...base, kind: "dm" }).success,
      false,
    );
    assert.equal(
      sendTeamMessageBodySchema.safeParse({ ...base, kind: "broadcast", to_member_id: "m2" })
        .success,
      false,
    );
    assert.equal(
      sendTeamMessageBodySchema.safeParse({ ...base, kind: "dm", to_member_id: "m2" }).success,
      true,
    );
    assert.equal(sendTeamMessageBodySchema.safeParse({ ...base, kind: "broadcast" }).success, true);
    assert.equal(
      sendTeamMessageBodySchema.safeParse({ from_member_id: "m1", kind: "dm", to_member_id: "m2", body: "" })
        .success,
      false,
    );
  });

  it("clamps the team events query", () => {
    const parsed = teamEventsQuerySchema.parse({});
    assert.equal(parsed.after_seq, 0);
    assert.equal(parsed.limit, 200);
    assert.equal(teamEventsQuerySchema.safeParse({ after_seq: -1 }).success, false);
    assert.equal(teamEventsQuerySchema.safeParse({ limit: 1001 }).success, false);
    const coerced = teamEventsQuerySchema.parse({ after_seq: "12", limit: "30" });
    assert.equal(coerced.after_seq, 12);
    assert.equal(coerced.limit, 30);
  });

  it("parses minimal entity samples", () => {
    assert.equal(
      teamSchema.safeParse({
        id: "t1",
        name: "team",
        parent_session_id: "s1",
        status: "active",
        lead_member_id: null,
        max_messages: 100,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      }).success,
      true,
    );
    assert.equal(
      teamMemberSchema.safeParse({
        id: "m1",
        team_id: "t1",
        name: "lead",
        role: "lead",
        harness_id: "mock",
        harness_slot: null,
        harness_profile: null,
        model: null,
        effort: null,
        permission_mode: null,
        writable_scope: null,
        status: "idle",
        session_id: "s2",
        last_error: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      }).success,
      true,
    );
    assert.equal(
      teamTaskSchema.safeParse({
        id: "k1",
        team_id: "t1",
        title: "do",
        description: "desc",
        acceptance: null,
        assignee_member_id: null,
        status: "pending",
        priority: 0,
        depends_on: [],
        writable_scope: null,
        artifacts: [{ kind: "file", ref: "a.txt" }],
        max_attempts: 3,
        attempt_count: 0,
        result_summary: null,
        created_by_member_id: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
        started_at: null,
        ended_at: null,
      }).success,
      true,
    );
    assert.equal(
      teamAttemptSchema.safeParse({
        id: "a1",
        task_id: "k1",
        member_id: "m1",
        team_id: "t1",
        attempt_no: 1,
        status: "queued",
        session_id: "s2",
        turn_id: null,
        error: null,
        usage: null,
        result_text: null,
        created_at: "2026-01-01T00:00:00Z",
        started_at: null,
        ended_at: null,
      }).success,
      true,
    );
    assert.equal(
      teamMessageSchema.safeParse({
        id: "msg1",
        client_message_id: null,
        team_id: "t1",
        from_member_id: "m1",
        kind: "broadcast",
        to_member_id: null,
        body: "hi",
        auto_reply: false,
        in_reply_to_message_id: null,
        created_at: "2026-01-01T00:00:00Z",
      }).success,
      true,
    );
    assert.equal(
      teamDeliverySchema.safeParse({
        id: "d1",
        team_id: "t1",
        message_id: "msg1",
        recipient_member_id: "m2",
        seq: 1,
        status: "pending",
        delivered_at: null,
        delivered_turn_id: null,
        validation_error: null,
        file_rel: "inbox/d1.json",
        created_at: "2026-01-01T00:00:00Z",
      }).success,
      true,
    );
    assert.equal(
      teamEventSchema.safeParse({
        seq: 1,
        team_id: "t1",
        ts: "2026-01-01T00:00:00Z",
        type: "team.created",
        data: { team_id: "t1" },
      }).success,
      true,
    );
  });
});
