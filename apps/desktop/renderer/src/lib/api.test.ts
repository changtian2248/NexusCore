import { describe, expect, it } from "vitest";
import type { SessionView } from "@nexuscore/contracts";
import {
  ApiError,
  createApi,
  parseErrorEnvelope,
  toApiError,
  type FetchLike,
} from "./api.js";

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

function makeFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): { readonly fetchImpl: FetchLike; readonly calls: Call[] } {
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

const SESSION: SessionView = {
  id: "s-1",
  title: "测试会话",
  harness: "mock",
  harness_locked: false,
  harness_session_id: null,
  harness_slot: null,
  harness_profile: null,
  model: "mock-fast",
  effort: null,
  permission_mode: null,
  workspace_path: null,
  status: "draft",
  adapter_protocol_version: 1,
  created_at: "2026-12-17T00:00:00.000Z",
  updated_at: "2026-12-17T00:00:00.000Z",
  last_seq: 0,
};

describe("api：错误信封解析", () => {
  it("解析标准错误信封：code / message / hint / status / details", () => {
    const shape = parseErrorEnvelope(
      {
        error: {
          code: "NXC-SESSION-BUSY",
          message: "会话正在运行，不能修改",
          hint: "等本轮结束或取消后再改",
          details: { session_id: "s-1" },
        },
      },
      409,
    );
    expect(shape).toEqual({
      code: "NXC-SESSION-BUSY",
      message: "会话正在运行，不能修改",
      hint: "等本轮结束或取消后再改",
      status: 409,
      details: { session_id: "s-1" },
    });
  });

  it("hint 为 null 或缺失时保留 null；code / message 缺失时给出回退", () => {
    const withNullHint = parseErrorEnvelope(
      { error: { code: "NXC-VALIDATION-INVALID_REQUEST", message: "请求不合法", hint: null, details: {} } },
      400,
    );
    expect(withNullHint.hint).toBeNull();
    expect(withNullHint.code).toBe("NXC-VALIDATION-INVALID_REQUEST");

    const malformed = parseErrorEnvelope({ error: { code: "", message: "", hint: 42 } }, 500);
    expect(malformed.code).toBe("NXC-UNKNOWN");
    expect(malformed.message).toBe("请求失败（HTTP 500）");
    expect(malformed.hint).toBeNull();
    expect(malformed.status).toBe(500);
  });

  it("502 / 504 无信封（代理在后端未启动时的响应）→ 未连接到本地服务", () => {
    for (const status of [502, 504]) {
      const shape = parseErrorEnvelope(undefined, status);
      expect(shape.code).toBe("NXC-CLIENT-LOCAL_SERVICE_UNAVAILABLE");
      expect(shape.message).toBe("未连接到本地服务");
      expect(shape.hint).toContain("自动重试");
      expect(shape.status).toBe(status);
    }
    // 有合法错误信封的 502 仍按信封解析
    const withEnvelope = parseErrorEnvelope(
      { error: { code: "NXC-HARNESS-EXEC_FAILED", message: "执行失败", hint: "重试", details: {} } },
      502,
    );
    expect(withEnvelope.code).toBe("NXC-HARNESS-EXEC_FAILED");
  });

  it("其它无信封状态与网络错误（status 0）给出中文可读提示", () => {
    const notFound = parseErrorEnvelope("<html>not found</html>", 404);
    expect(notFound.code).toBe("NXC-CLIENT-HTTP_404");
    expect(notFound.message).toBe("请求失败（HTTP 404）");
    expect(notFound.hint).toBeNull();

    const network = parseErrorEnvelope(undefined, 0);
    expect(network.code).toBe("NXC-CLIENT-NETWORK");
    expect(network.message).toBe("无法连接本地服务");
    expect(network.hint).toBeTruthy();
    expect(network.status).toBe(0);
  });
});

describe("api：REST 封装", () => {
  it("listSessions / listHarnesses / listEvents：路径、查询参数与解析", async () => {
    const { fetchImpl, calls } = makeFetch((url) => {
      if (url === "/api/v1/sessions") return jsonResponse({ sessions: [SESSION] });
      if (url === "/api/v1/harnesses") return jsonResponse({ harnesses: [{ id: "mock" }] });
      if (url.startsWith("/api/v1/events")) {
        return jsonResponse({ events: [], last_seq: 12, head_seq: 20, has_more: true });
      }
      return jsonResponse({}, 404);
    });
    const api = createApi(fetchImpl);

    expect(await api.listSessions()).toEqual([SESSION]);
    expect(await api.listHarnesses()).toEqual([{ id: "mock" }]);
    const page = await api.listEvents(12, 300);
    expect(page).toEqual({ events: [], last_seq: 12, head_seq: 20, has_more: true });

    expect(calls.map((call) => call.url)).toEqual([
      "/api/v1/sessions",
      "/api/v1/harnesses",
      "/api/v1/events?after_seq=12&limit=300",
    ]);
    for (const call of calls) {
      expect(call.init?.method).toBe("GET");
      expect(call.init?.body).toBeUndefined();
    }
  });

  it("createSession / patchSession：方法、JSON 体与路径编码正确", async () => {
    const { fetchImpl, calls } = makeFetch((url, init) => {
      if (url === "/api/v1/sessions" && init?.method === "POST") {
        return jsonResponse({ session: SESSION }, 201);
      }
      if (url.startsWith("/api/v1/sessions/") && init?.method === "PATCH") {
        return jsonResponse({ session: { ...SESSION, title: "改名" } });
      }
      return jsonResponse({ error: { code: "NXC-NOT_FOUND-ROUTE", message: "no", hint: null, details: {} } }, 404);
    });
    const api = createApi(fetchImpl);

    const created = await api.createSession({ harness: "mock", title: "测试会话" });
    expect(created.id).toBe("s-1");
    const patched = await api.patchSession("s/1 2", { title: "改名" });
    expect(patched.title).toBe("改名");

    expect(calls[0]?.url).toBe("/api/v1/sessions");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ harness: "mock", title: "测试会话" });
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers["Content-Type"]).toBe("application/json");

    expect(calls[1]?.url).toBe("/api/v1/sessions/s%2F1%202");
    expect(calls[1]?.init?.method).toBe("PATCH");
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({ title: "改名" });
  });

  it("postMessage / cancelSession：返回结构解析与请求体", async () => {
    const { fetchImpl, calls } = makeFetch((url) => {
      if (url === "/api/v1/sessions/s-1/messages") {
        return jsonResponse(
          {
            turn_id: "turn-9",
            user_item_id: "turn-9:user:0",
            session: { ...SESSION, status: "running", harness_locked: true },
          },
          202,
        );
      }
      if (url === "/api/v1/sessions/s-1/cancel") {
        return jsonResponse({ turn_id: "turn-9" }, 202);
      }
      return jsonResponse({}, 404);
    });
    const api = createApi(fetchImpl);

    const sent = await api.postMessage("s-1", "你好");
    expect(sent.turn_id).toBe("turn-9");
    expect(sent.user_item_id).toBe("turn-9:user:0");
    expect(sent.session.status).toBe("running");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ text: "你好" });

    const cancelled = await api.cancelSession("s-1");
    expect(cancelled.turn_id).toBe("turn-9");
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({});
  });

  it("409 错误信封 → 抛出 ApiError，带 code / message / hint / status", async () => {
    const { fetchImpl } = makeFetch(() =>
      jsonResponse(
        {
          error: {
            code: "NXC-SESSION-BUSY",
            message: "会话正在运行，不能修改",
            hint: "等本轮结束或取消后再改",
            details: {},
          },
        },
        409,
      ),
    );
    const api = createApi(fetchImpl);
    const error = await captureError(api.patchSession("s-1", { title: "x" }));
    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe("NXC-SESSION-BUSY");
    expect(error.message).toBe("会话正在运行，不能修改");
    expect(error.hint).toBe("等本轮结束或取消后再改");
    expect(error.status).toBe(409);
    expect(error.isConnectivityError).toBe(false);
  });

  it("fetch 网络异常 → ApiError（中文提示、status 0、可重试）", async () => {
    const { fetchImpl } = makeFetch(() => {
      throw new TypeError("fetch failed");
    });
    const api = createApi(fetchImpl);
    const error = await captureError(api.listSessions());
    expect(error.code).toBe("NXC-CLIENT-NETWORK");
    expect(error.message).toBe("无法连接本地服务");
    expect(error.hint).toContain("自动重试");
    expect(error.status).toBe(0);
    expect(error.isConnectivityError).toBe(true);
  });

  it("代理 502（非 JSON 文本）→ ApiError：未连接到本地服务", async () => {
    const { fetchImpl } = makeFetch(
      () => new Response("Bad Gateway", { status: 502, headers: { "Content-Type": "text/plain" } }),
    );
    const api = createApi(fetchImpl);
    const error = await captureError(api.listHarnesses());
    expect(error.status).toBe(502);
    expect(error.message).toBe("未连接到本地服务");
    expect(error.isConnectivityError).toBe(true);
  });

  it("200 但响应体畸形或为空 → bad response 错误", async () => {
    const malformed = makeFetch(() => jsonResponse({ sessions: "not-an-array" }));
    const error1 = await captureError(createApi(malformed.fetchImpl).listSessions());
    expect(error1.code).toBe("NXC-CLIENT-BAD_RESPONSE");

    const empty = makeFetch(() => new Response("", { status: 200 }));
    const error2 = await captureError(createApi(empty.fetchImpl).listHarnesses());
    expect(error2.code).toBe("NXC-CLIENT-BAD_RESPONSE");
  });

  it("toApiError：透传 ApiError，未知异常归一为网络错误", () => {
    const original = new ApiError({ code: "NXC-X", message: "m", hint: null, status: 400 });
    expect(toApiError(original)).toBe(original);
    const normalized = toApiError(new Error("boom"));
    expect(normalized.code).toBe("NXC-CLIENT-NETWORK");
    expect(normalized.status).toBe(0);
  });
});

describe("api：请求超时", () => {
  it("fetch 永不 resolve → 超时后抛出 NXC-CLIENT-TIMEOUT（不悬挂）", async () => {
    const fetchImpl: FetchLike = () => new Promise<Response>(() => undefined);
    const api = createApi(fetchImpl, { timeoutMs: 25 });
    const error = await captureError(api.listSessions());
    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe("NXC-CLIENT-TIMEOUT");
    expect(error.message).toBe("请求超时");
    expect(error.status).toBe(0);
  });

  it("response.text() 永不 resolve → 同样按超时失败", async () => {
    const hanging = {
      ok: true,
      status: 200,
      text: () => new Promise<string>(() => undefined),
    } as unknown as Response;
    const fetchImpl: FetchLike = async () => hanging;
    const api = createApi(fetchImpl, { timeoutMs: 25 });
    const error = await captureError(api.listSessions());
    expect(error.code).toBe("NXC-CLIENT-TIMEOUT");
  });

  it("超时前正常返回的请求不受影响", async () => {
    const { fetchImpl, calls } = makeFetch(() => jsonResponse({ sessions: [SESSION] }));
    const api = createApi(fetchImpl, { timeoutMs: 200 });
    expect(await api.listSessions()).toEqual([SESSION]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
  });
});
