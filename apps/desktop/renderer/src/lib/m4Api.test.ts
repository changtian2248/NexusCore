import { describe, expect, it } from "vitest";
import type {
  CapabilityProfile,
  DispatchDecision,
  TaskIsolation,
  TeamBudgetStatus,
  TeamPolicy,
  TeamTask,
} from "@nexuscore/contracts";
import { ApiError, createApi, type FetchLike } from "./api.js";

interface Call {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeFetch(handler: (url: string, init?: RequestInit) => Response): {
  readonly fetchImpl: FetchLike;
  readonly calls: Call[];
} {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  return { fetchImpl, calls };
}

async function captureError(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error("预期应抛出 ApiError");
}

const PROFILE = { id: "p-1", key: "harness=h", harness_id: "h" } as unknown as CapabilityProfile;

const TASK = { id: "k-1", team_id: "t-1", status: "pending" } as unknown as TeamTask;

const ISOLATION = {
  id: "i-1",
  team_id: "t-1",
  task_id: "k-1",
  status: "active",
  created_at: "2026-12-18T00:00:00.000Z",
} as unknown as TaskIsolation;

const DECISION = {
  team_id: "t-1",
  task_id: "k-1",
  strategy: "balanced",
  task_kind: null,
  decided_at: "2026-12-18T00:00:00.000Z",
  locked_member_id: null,
  recommended_member_id: "m-1",
  candidates: [],
  excluded: [],
  budget: {
    hard_cap_tokens: null,
    soft_cap_tokens: null,
    used_tokens: 0,
    reserved_tokens: 0,
    available_tokens: null,
    would_reserve_tokens: 0,
    allowed: true,
    reason: null,
  },
} as unknown as DispatchDecision;

const POLICY = {
  team_id: "t-1",
  strategy: "balanced",
  weights: null,
  default_auto_dispatch: true,
  isolation_mode: "auto",
  auto_merge: false,
  updated_at: "2026-12-18T00:00:00.000Z",
} as unknown as TeamPolicy;

const BUDGET = {
  team_id: "t-1",
  hard_cap_tokens: null,
  soft_cap_tokens: null,
  unknown_reserve_tokens: 10_000_000,
  used_tokens: 100,
  reserved_tokens: 50,
  available_tokens: null,
  soft_limit_reached: false,
  hard_limit_reached: false,
  members: [],
  updated_at: "2026-12-18T00:00:00.000Z",
} as unknown as TeamBudgetStatus;

describe("M4 画像 API", () => {
  it("listProfiles 不带参数", async () => {
    const { fetchImpl, calls } = makeFetch(() => jsonResponse({ profiles: [PROFILE] }));
    const result = await createApi(fetchImpl).listProfiles();
    expect(result).toEqual([PROFILE]);
    expect(calls[0]?.url).toBe("/api/v1/profiles");
    expect(calls[0]?.init?.method ?? "GET").toBe("GET");
  });

  it("listProfiles 带 harnessId 与 includeObserved=false", async () => {
    const { fetchImpl, calls } = makeFetch(() => jsonResponse({ profiles: [] }));
    await createApi(fetchImpl).listProfiles({ harnessId: "claude code", includeObserved: false });
    expect(calls[0]?.url).toBe("/api/v1/profiles?harness_id=claude+code&include_observed=0");
  });

  it("createProfile / patchProfile / resetProfile", async () => {
    const { fetchImpl, calls } = makeFetch(() => jsonResponse({ profile: PROFILE }));
    const api = createApi(fetchImpl);
    const createBody = { harness_id: "h", label: "L", subjective: {} };
    await api.createProfile(createBody as never);
    expect(calls[0]?.url).toBe("/api/v1/profiles");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual(createBody);

    await api.patchProfile("a b/c", { label: "新" } as never);
    expect(calls[1]?.url).toBe("/api/v1/profiles/a%20b%2Fc");
    expect(calls[1]?.init?.method).toBe("PATCH");
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({ label: "新" });

    await api.resetProfile("a b/c");
    expect(calls[2]?.url).toBe("/api/v1/profiles/a%20b%2Fc/reset");
    expect(calls[2]?.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[2]?.init?.body))).toEqual({});
  });

  it("坏响应抛 NXC-CLIENT-BAD_RESPONSE", async () => {
    const { fetchImpl } = makeFetch(() => jsonResponse({ profile: "nope" }));
    const error = await captureError(createApi(fetchImpl).patchProfile("p-1", {} as never));
    expect(error.code).toBe("NXC-CLIENT-BAD_RESPONSE");
  });
});

describe("M4 派单 API", () => {
  it("recommendDispatch 原样 body 并解析 decision", async () => {
    const { fetchImpl, calls } = makeFetch(() => jsonResponse({ decision: DECISION }));
    const body = { team_id: "t-1", strategy: "quality" } as never;
    const result = await createApi(fetchImpl).recommendDispatch(body);
    expect(result).toEqual(DECISION);
    expect(calls[0]?.url).toBe("/api/v1/dispatch/recommend");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual(body);
  });

  it("decision 形状非法时抛 bad response", async () => {
    const { fetchImpl } = makeFetch(() =>
      jsonResponse({ decision: { strategy: "balanced", candidates: [] } }),
    );
    const error = await captureError(createApi(fetchImpl).recommendDispatch({ team_id: "t" } as never));
    expect(error.code).toBe("NXC-CLIENT-BAD_RESPONSE");
  });
});

describe("M4 策略 API", () => {
  it("getTeamPolicy / patchTeamPolicy", async () => {
    const { fetchImpl, calls } = makeFetch(() => jsonResponse({ policy: POLICY }));
    const api = createApi(fetchImpl);
    const got = await api.getTeamPolicy("t 1");
    expect(got).toEqual(POLICY);
    expect(calls[0]?.url).toBe("/api/v1/teams/t%201/policy");
    expect(calls[0]?.init?.method ?? "GET").toBe("GET");

    await api.patchTeamPolicy("t-1", { strategy: "budget" });
    expect(calls[1]?.url).toBe("/api/v1/teams/t-1/policy");
    expect(calls[1]?.init?.method).toBe("PATCH");
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({ strategy: "budget" });
  });

  it("策略缺少 team_id 时抛 bad response", async () => {
    const { fetchImpl } = makeFetch(() => jsonResponse({ policy: { strategy: "balanced" } }));
    const error = await captureError(createApi(fetchImpl).getTeamPolicy("t-1"));
    expect(error.code).toBe("NXC-CLIENT-BAD_RESPONSE");
  });
});

describe("M4 重派 API", () => {
  it("reassignTeamTask 返回 task 与 decision 对象", async () => {
    const { fetchImpl, calls } = makeFetch(() =>
      jsonResponse({ task: TASK, decision: DECISION }),
    );
    const result = await createApi(fetchImpl).reassignTeamTask("t-1", "k/1", {
      member_id: "m-2",
    } as never);
    expect(result).toEqual({ task: TASK, decision: DECISION });
    expect(calls[0]?.url).toBe("/api/v1/teams/t-1/tasks/k%2F1/reassign");
    expect(calls[0]?.init?.method).toBe("POST");
  });

  it("reassignTeamTask 返回 decision null", async () => {
    const { fetchImpl } = makeFetch(() => jsonResponse({ task: TASK, decision: null }));
    const result = await createApi(fetchImpl).reassignTeamTask("t-1", "k-1", { auto: true } as never);
    expect(result.decision).toBeNull();
  });

  it("reassign 响应缺 task 时抛 bad response", async () => {
    const { fetchImpl } = makeFetch(() => jsonResponse({ decision: null }));
    const error = await captureError(
      createApi(fetchImpl).reassignTeamTask("t-1", "k-1", { auto: true } as never),
    );
    expect(error.code).toBe("NXC-CLIENT-BAD_RESPONSE");
  });
});

describe("M4 预算 API", () => {
  it("getTeamBudget / patchTeamBudget（hard_cap_tokens: null）", async () => {
    const { fetchImpl, calls } = makeFetch(() => jsonResponse({ budget: BUDGET }));
    const api = createApi(fetchImpl);
    expect(await api.getTeamBudget("t-1")).toEqual(BUDGET);
    expect(calls[0]?.url).toBe("/api/v1/teams/t-1/budget");

    await api.patchTeamBudget("t-1", { hard_cap_tokens: null });
    expect(calls[1]?.init?.method).toBe("PATCH");
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({ hard_cap_tokens: null });
  });

  it("listBudgetReservations 带 status/limit query", async () => {
    const { fetchImpl, calls } = makeFetch(() => jsonResponse({ reservations: [] }));
    await createApi(fetchImpl).listBudgetReservations("t-1", { status: "reserved", limit: 20 });
    expect(calls[0]?.url).toBe(
      "/api/v1/teams/t-1/budget/reservations?status=reserved&limit=20",
    );
  });

  it("预算缺少 used_tokens 时抛 bad response", async () => {
    const { fetchImpl } = makeFetch(() =>
      jsonResponse({ budget: { team_id: "t-1", reserved_tokens: 1 } }),
    );
    const error = await captureError(createApi(fetchImpl).getTeamBudget("t-1"));
    expect(error.code).toBe("NXC-CLIENT-BAD_RESPONSE");
  });
});

describe("M4 隔离 API", () => {
  it("listTaskIsolations", async () => {
    const { fetchImpl, calls } = makeFetch(() => jsonResponse({ isolations: [ISOLATION] }));
    const result = await createApi(fetchImpl).listTaskIsolations("t-1", "k-1");
    expect(result).toEqual([ISOLATION]);
    expect(calls[0]?.url).toBe("/api/v1/teams/t-1/tasks/k-1/isolations");
  });

  it("mergeIsolation 默认 body {} 与显式 isolation_id", async () => {
    const { fetchImpl, calls } = makeFetch(() =>
      jsonResponse({ isolation: ISOLATION, task: TASK }),
    );
    const api = createApi(fetchImpl);
    const first = await api.mergeIsolation("t-1", "k-1");
    expect(first).toEqual({ isolation: ISOLATION, task: TASK });
    expect(calls[0]?.url).toBe("/api/v1/teams/t-1/tasks/k-1/merge");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({});

    await api.mergeIsolation("t-1", "k-1", { isolation_id: "i-9" });
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({ isolation_id: "i-9" });
  });

  it("rollbackIsolation 返回 rolled_back_files", async () => {
    const { fetchImpl, calls } = makeFetch(() =>
      jsonResponse({ isolation: ISOLATION, rolled_back_files: ["a.ts", "b.ts"] }),
    );
    const result = await createApi(fetchImpl).rollbackIsolation("t-1", "k-1");
    expect(result.rolled_back_files).toEqual(["a.ts", "b.ts"]);
    expect(calls[0]?.url).toBe("/api/v1/teams/t-1/tasks/k-1/rollback");
    expect(calls[0]?.init?.method).toBe("POST");
  });

  it("rollback 响应 rolled_back_files 非字符串数组时抛 bad response", async () => {
    const { fetchImpl } = makeFetch(() =>
      jsonResponse({ isolation: ISOLATION, rolled_back_files: [1] }),
    );
    const error = await captureError(createApi(fetchImpl).rollbackIsolation("t-1", "k-1"));
    expect(error.code).toBe("NXC-CLIENT-BAD_RESPONSE");
  });
});
