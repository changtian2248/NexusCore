/**
 * C6/C5 安全面端点：紧急停止、在跑清单、统一审计、秘密扫描误报名单。
 * 全是主人面——会话/工具/UI 包凭据在鉴权钩子那层就进不来，
 * 智能体看不到审计，更解除不了紧急停止。
 */
import { ERROR_CODES, loc } from "@nexuscore/contracts";
import type { FastifyInstance } from "fastify";
import type { Store } from "../db.js";
import { HttpError } from "../errors.js";
import type { SessionRuntime } from "../runtime.js";
import type { SecurityAudit } from "./audit.js";
import { EmergencyStop } from "./emergency-stop.js";
import type { DiagnosticsService } from "../diagnostics.js";
import { executionPolicy, setExecutionPolicy, type ExecutionAction, type ExecutionDecision } from "./execution-policy.js";
import { probeProcessSandbox, verifyHighRiskSandbox } from "../isolation/process-sandbox.js";
import { localized } from "../locale.js";

export interface SecurityServices {
  audit: SecurityAudit;
  emergencyStop: EmergencyStop;
  diagnostics?: DiagnosticsService;
}

export function registerSecurityRoutes(
  app: FastifyInstance,
  store: Store,
  runtime: SessionRuntime,
  security: SecurityServices,
): void {
  const { audit, emergencyStop } = security;

  app.get("/api/v1/security/emergency-stop", async () => ({
    state: emergencyStop.state(),
    running: emergencyStop.running(),
  }));

  app.post("/api/v1/security/emergency-stop/engage", async (request) => {
    const body = (request.body ?? {}) as { reason?: unknown };
    const reason = typeof body.reason === "string" && body.reason.trim() !== "" ? body.reason.slice(0, 500) : null;
    const result = await emergencyStop.engage({
      by: "owner",
      reason,
      cancelAll: () => runtime.cancelAll(),
    });
    return { state: result.state, cancelled: result.cancelled, failed: result.failed, running: emergencyStop.running() };
  });

  app.post("/api/v1/security/emergency-stop/release", async () => ({
    state: emergencyStop.release("owner"),
    running: emergencyStop.running(),
  }));

  app.get("/api/v1/security/running", async () => emergencyStop.running());

  app.get("/api/v1/security/audit", async (request) => {
    const query = request.query as Record<string, string | undefined>;
    const limit = query["limit"] === undefined ? 100 : Number(query["limit"]);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc("limit 取 1..500", "limit takes 1..500"));
    }
    return {
      entries: audit.merged({
        limit,
        ...(query["actor"] ? { actor: query["actor"] } : {}),
        ...(query["action"] ? { action: query["action"] } : {}),
        ...(query["result"] ? { result: query["result"] } : {}),
        ...(query["object_id"] ? { objectId: query["object_id"] } : {}),
      }),
      // 明说没并进来的：记忆访问记录在独立记忆库，有自己的查询面，
      // 这里不假装一处查全了。
      not_included: localized(loc(
        "记忆访问记录在独立记忆库里（记忆页可查），不在这份合并结果里",
        "Memory access records live in the separate memory store (see the memory page) and aren't in this merged result",
      )),
    };
  });

  app.get("/api/v1/security/secret-scan/allowlist", async () => ({
    entries: store.db
      .prepare("SELECT fingerprint, kind, note, created_at FROM secret_scan_allowlist ORDER BY created_at DESC")
      .all(),
  }));

  app.delete<{ Params: { fingerprint: string } }>(
    "/api/v1/security/secret-scan/allowlist/:fingerprint",
    async (request) => {
      const result = store.db
        .prepare("DELETE FROM secret_scan_allowlist WHERE fingerprint = ?")
        .run(request.params.fingerprint);
      audit.record({
        actor: "owner", action: "secret_scan.allowlist_removed", result: "executed",
        detail: { fingerprint_prefix: request.params.fingerprint.slice(0, 12), removed: Number(result.changes) },
      });
      return { removed: Number(result.changes) > 0 };
    },
  );

  /* C2 系统执行策略：外部配置/安装/恢复/扩展启用，用户自己配。 */
  app.get("/api/v1/security/execution-policy", async () => ({ policy: executionPolicy(store) }));
  app.put("/api/v1/security/execution-policy", async (request) => {
    const body = (request.body ?? {}) as { actions?: Partial<Record<ExecutionAction, ExecutionDecision>> };
    return { policy: setExecutionPolicy(store, body.actions ?? {}) };
  });

  /* 8.3 高风险能力进程级隔离探测与金丝雀核验（bubblewrap）。 */
  app.get("/api/v1/security/sandbox", async (request) => {
    const refresh = (request.query as Record<string, string | undefined>)["refresh"] === "1";
    return probeProcessSandbox(refresh);
  });

  app.post("/api/v1/security/sandbox/verify", async () =>
    verifyHighRiskSandbox(store.dataDir),
  );

  /* D11 诊断：库健康、崩溃留下的 unknown、worker 异常，一处看全。 */
  app.get("/api/v1/diagnostics", async (request) => {
    if (security.diagnostics === undefined) throw new Error("诊断服务未接线");
    return security.diagnostics.snapshot((request.query as Record<string,string>)["full"] === "1");
  });
  app.post("/api/v1/diagnostics/export", async () => {
    if (security.diagnostics === undefined) throw new Error("诊断服务未接线");
    const out = security.diagnostics.exportBundle();
    return { path: out.path, contains: out.bundle["contains"] };
  });
}
