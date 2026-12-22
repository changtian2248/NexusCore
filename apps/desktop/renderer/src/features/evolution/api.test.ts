import { describe, expect, it, vi } from "vitest";
import { createEvolutionApi, MAX_INHERITED_ENTRIES, parseProposalJson, splitEntryIds } from "./api.js";

describe("evolution offline helpers", () => {
  it("deduplicates manual entry IDs", () => {
    expect(splitEntryIds("a, b\na，b")).toEqual(["a", "b"]);
  });

  it("parses only proposal objects and caps inherit requests", () => {
    expect(parseProposalJson("[]").ok).toBe(false);
    expect(MAX_INHERITED_ENTRIES).toBe(100);
  });

  it("loads source scopes from CT5 and keeps only exact ownership matches", async () => {
    const fetchImpl = vi.fn(async (input: string, _init?: RequestInit) => {
      if (input === "/api/v1/memory/scopes") {
        return new Response(JSON.stringify({ scopes: [
          { id: "scope_mission_mission-1", kind: "mission", owner: "owner", name: "M", access_policy: "granted", created_at: "now", updated_at: "now" },
          { id: "scope_mission_mission-2", kind: "mission", owner: "owner", name: "X", access_policy: "granted", created_at: "now", updated_at: "now" },
          { id: "scope_agent_agent-1", kind: "agent", owner: "owner", name: "A", access_policy: "granted", created_at: "now", updated_at: "now" },
          { id: "scope_agent_agent-2", kind: "agent", owner: "owner", name: "Y", access_policy: "granted", created_at: "now", updated_at: "now" },
          { id: "scope_user_default", kind: "user", owner: "owner", name: "U", access_policy: "granted", created_at: "now", updated_at: "now" },
        ] }), { status: 200 });
      }
      return new Response(JSON.stringify({ scope_id: "scope_mission_mission-1", items: [], total: 0 }), { status: 200 });
    });
    const api = createEvolutionApi(fetchImpl);
    const scopes = await api.listSourceScopes({ id: "agent-1", mission_id: "mission-1" });
    expect(scopes.map((scope) => scope.id)).toEqual(["scope_mission_mission-1", "scope_agent_agent-1"]);
    await api.listEntries("scope_mission_mission-1");
    expect(fetchImpl.mock.calls[1]?.[0]).toBe("/api/v1/memory/tools/nexus_memory.search");
    expect(JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body))).toMatchObject({
      scope_id: "scope_mission_mission-1", query: "", limit: 50,
    });
  });

  it("loads mission agents from the mission detail endpoint (no /agents route)", async () => {
    const fetchImpl = vi.fn(async (input: string, _init?: RequestInit) => {
      if (input === "/api/v1/missions/mission%2F1") {
        return new Response(JSON.stringify({
          mission: { id: "mission/1" },
          agents: [{ id: "agent-1", name: "Lead" }, { id: "agent-2", name: "Member" }],
          schedules: [], active_cycle: null, latest_cycle: null,
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: { code: "NXC-NOT_FOUND-ROUTE", message: "no route" } }), { status: 404 });
    });
    const api = createEvolutionApi(fetchImpl);
    const agents = await api.listAgents("mission/1");
    expect(agents.map((agent) => agent.id)).toEqual(["agent-1", "agent-2"]);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe("/api/v1/missions/mission%2F1");
  });

  it("deduplicates inheritance IDs and rejects more than 100", async () => {
    const fetchImpl = vi.fn(async (_input: string, _init?: RequestInit) => new Response("{}", { status: 200 }));
    const api = createEvolutionApi(fetchImpl);
    await expect(api.deriveAgent("agent-1", {
      mission_id: "mission-1",
      name: "derived",
      inherit_entry_ids: Array.from({ length: 101 }, (_, index) => `entry-${index}`),
    })).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("omits blank binding reasons and never sends session IDs", async () => {
    const fetchImpl = vi.fn(async (_input: string, _init?: RequestInit) => new Response("{}", { status: 200 }));
    const api = createEvolutionApi(fetchImpl);
    await api.changeBinding("agent-1", {
      harness_id: "harness-1",
      reason: "  ",
    });
    const body = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;
    expect(body).toEqual({ harness_id: "harness-1" });
    expect(body).not.toHaveProperty("reason");
    expect(body).not.toHaveProperty("session_id");
  });

  it("accepts string and null session_id/team_member_id from activateAgent (B72 #1)", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      agent: { id: "agent-1", name: "Member", status: "active" },
      session_id: "sess-1",
      team_member_id: null,
    }), { status: 200 }));
    const api = createEvolutionApi(fetchImpl);
    const res = await api.activateAgent("agent-1");
    expect(res.session_id).toBe("sess-1");
    expect(res.team_member_id).toBeNull();
  });
});
