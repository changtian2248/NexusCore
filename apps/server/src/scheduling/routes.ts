/** 第六阶段调度线路由（B8/B9/B13/B15/B16）。全是 owner 面。 */
import type { FastifyInstance } from "fastify";
import type { Store } from "../db.js";
import { concurrencyLimits } from "../teams/worker.js";
import type { ProviderService } from "../providers/service.js";
import type { BudgetFaceService } from "./budget-face.js";
import type { ExtensionService } from "./extensions.js";
import type { OpsService } from "./ops.js";
import { getResourceBudget, setResourceBudgetProfile } from "./resource-budget.js";
import type { WakeService } from "./wakes.js";

export interface SchedulingServices {
  wakes: WakeService; extensions: ExtensionService; ops: OpsService;
  budgetFace: BudgetFaceService; store: Store;
  providers?: ProviderService;
}

const body = (r: { body?: unknown }) => (r.body ?? {}) as Record<string, never>;

export function registerSchedulingRoutes(app: FastifyInstance, s: SchedulingServices): void {
  /* B13 唤醒 */
  app.get("/api/v1/wakes", async (r) => ({ wakes: s.wakes.list(r.query as Record<string, string>), presence: s.wakes.runtimePresence() }));
  app.post("/api/v1/wakes", async (r, reply) => reply.status(201).send({ wake: s.wakes.create(body(r) as never) }));
  app.get<{ Params: { id: string } }>("/api/v1/wakes/:id", async (r) => ({ wake: s.wakes.get(r.params.id) }));
  app.patch<{ Params: { id: string } }>("/api/v1/wakes/:id", async (r) => ({ wake: s.wakes.patch(r.params.id, body(r) as never) }));
  app.post("/api/v1/wakes/tick", async () => s.wakes.tick());
  app.get("/api/v1/runtime/presence", async () => s.wakes.runtimePresence());
  app.post("/api/v1/user-requests", async (r, reply) => {
    const b = body(r) as unknown as { session_id?: string; text: string };
    return reply.status(201).send({ id: s.wakes.recordUserRequest(b.session_id ?? null, b.text) });
  });

  /* B9 统一配置面 */
  app.get("/api/v1/extensions", async (r) => s.extensions.list(r.query as Record<string, string>));
  app.get("/api/v1/extensions/native-dirs", async (r) => {
    const q = (r.query ?? {}) as Record<string, string>;
    const instances = s.providers?.listInstances().map((i) => ({ id: i.id, name: i.name, harness: i.harness, home_path: i.home_path })) ?? [];
    return s.extensions.scanNativeDirs(instances, q["workspace"] ?? null);
  });
  app.post("/api/v1/extensions/sync-native", async (r) => {
    const b = body(r) as unknown as { workspace?: string | null };
    const instances = s.providers?.listInstances().map((i) => ({ id: i.id, name: i.name, harness: i.harness, home_path: i.home_path })) ?? [];
    return s.extensions.syncNativeDirs(instances, b.workspace ?? null);
  });
  app.post("/api/v1/extensions", async (r, reply) => reply.status(201).send({ extension: s.extensions.create(body(r) as never) }));
  app.get<{ Params: { id: string } }>("/api/v1/extensions/:id", async (r) => ({ extension: s.extensions.get(r.params.id) }));
  app.patch<{ Params: { id: string } }>("/api/v1/extensions/:id", async (r) => ({ extension: s.extensions.patch(r.params.id, body(r) as never) }));
  app.delete<{ Params: { id: string } }>("/api/v1/extensions/:id", async (r) => s.extensions.remove(r.params.id));
  app.post<{ Params: { id: string } }>("/api/v1/extensions/:id/enable", async (r) => s.extensions.requestEnable(r.params.id, (body(r) as unknown as { confirm?: boolean }).confirm));
  app.post<{ Params: { id: string } }>("/api/v1/extensions/:id/disable", async (r) => ({ extension: s.extensions.disable(r.params.id) }));
  app.post<{ Params: { id: string } }>("/api/v1/extensions/:id/diagnose", async (r) => ({ diagnostic: await s.extensions.diagnose(r.params.id) }));

  /* B15 停得下来 */
  app.get("/api/v1/ops/running", async () => s.ops.running());
  app.post("/api/v1/ops/emergency-stop", async (r) => s.ops.emergencyStop((body(r) as unknown as { reason?: string }).reason));
  app.post("/api/v1/ops/resume", async () => s.ops.resume());
  app.post<{ Params: { kind: string; id: string } }>("/api/v1/ops/stop/:kind/:id", async (r) => s.ops.stopOne(r.params.kind, r.params.id));
  app.get("/api/v1/ops/digest", async (r) => s.ops.digest(Number((r.query as Record<string,string>)["hours"] ?? 24)));
  app.get("/api/v1/ops/notification-prefs", async () => ({ prefs: s.ops.prefs(), quiet_now: s.ops.inQuietHours() }));
  app.put("/api/v1/ops/notification-prefs", async (r) => ({ prefs: s.ops.setPrefs(body(r) as never) }));

  /* 9.5 后台任务资源限流（团队运行时 / CT 调度 / AutoDream 低配档并发与 CPU 预算） */
  app.get("/api/v1/ops/resource-budget", async () => getResourceBudget(s.store));
  app.put("/api/v1/ops/resource-budget", async (r) => {
    const b = body(r) as unknown as { profile?: string };
    return setResourceBudgetProfile(s.store, String(b.profile ?? ""));
  });

  /* B8 并发与任务派单契约（含每额度池上限） */
  app.get("/api/v1/dispatch/concurrency", async () => concurrencyLimits(s.store));
  app.put("/api/v1/dispatch/concurrency", async (r) => {
    const b = body(r) as unknown as {
      global?: number;
      per_harness?: number;
      per_pool_default?: number | null;
      per_pool?: Record<string, number>;
    };
    const prev = concurrencyLimits(s.store);
    const nextPool = b.per_pool !== undefined
      ? Object.fromEntries(
          Object.entries(b.per_pool).filter(
            ([, v]) => typeof v === "number" && Number.isFinite(v) && v >= 1,
          ).map(([k, v]) => [k, Math.trunc(v)]),
        )
      : prev.per_pool;
    const next = {
      global: typeof b.global === "number" && Number.isFinite(b.global) ? Math.max(1, Math.trunc(b.global)) : prev.global,
      per_harness: typeof b.per_harness === "number" && Number.isFinite(b.per_harness) ? Math.max(1, Math.trunc(b.per_harness)) : prev.per_harness,
      per_pool_default: b.per_pool_default === undefined
        ? prev.per_pool_default
        : b.per_pool_default === null
          ? null
          : typeof b.per_pool_default === "number" && Number.isFinite(b.per_pool_default)
            ? Math.max(1, Math.trunc(b.per_pool_default))
            : prev.per_pool_default,
      per_pool: nextPool,
    };
    s.store.setKv("b8.concurrency", JSON.stringify(next), new Date().toISOString());
    return next;
  });
  app.put<{ Params: { id: string } }>("/api/v1/team-tasks/:id/dispatch-contract", async (r) => {
    const task = s.store.getTeamTask(r.params.id);
    if (!task) return { error: "task_not_found" };
    s.store.updateTeamTask(r.params.id, { dispatch_contract_json: JSON.stringify(body(r)), updated_at: new Date().toISOString() });
    return { task_id: r.params.id, contract: body(r) };
  });

  /* B16 预飞与预算面 + 真实上下文占用端点 */
  app.get<{ Params: { id: string } }>("/api/v1/sessions/:id/context", async (r) => {
    const session = s.store.getSession(r.params.id);
    const instanceId = s.providers?.instanceForSession(r.params.id) ?? null;
    let contextLimitTokens: number | null = null;
    let limitSource: "model_catalog" | "unknown" = "unknown";
    if (instanceId && s.providers) {
      try {
        const inst = s.providers.getInstance(instanceId);
        const prov = s.providers.getProvider(inst.provider_id);
        const targetModel = session?.model ?? inst.defaults.model ?? prov.default_model;
        const entry = prov.models.find((m) => m.id === targetModel);
        if (entry?.context_tokens && entry.context_tokens > 0) {
          contextLimitTokens = entry.context_tokens;
          limitSource = "model_catalog";
        }
      } catch {
        // 实例/供应商已删则保持 unknown，不编上限
      }
    }
    return s.budgetFace.sessionContext(r.params.id, {
      instanceId,
      contextLimitTokens,
      limitSource,
      compactionSupported: null,
    });
  });
  app.post<{ Params: { id: string } }>("/api/v1/sessions/:id/preflight", async (r) => {
    const b = body(r) as unknown as { draft?: string; reduce_memory?: boolean; threshold_tokens?: number; attachment_ids?: string[] };
    return s.budgetFace.preflight(r.params.id, b.draft ?? "", b);
  });
  app.get<{ Params: { id: string } }>("/api/v1/sessions/:id/preflight-accuracy", async (r) => s.budgetFace.preflightAccuracy(r.params.id));
  app.get("/api/v1/budget/dashboard", async (r) => s.budgetFace.dashboard(Number((r.query as Record<string,string>)["days"] ?? 30)));
  app.get("/api/v1/budget/waste-review", async (r) => s.budgetFace.wasteReview(Number((r.query as Record<string,string>)["days"] ?? 7)));
  app.get("/api/v1/budget/export", async (r, reply) => {
    const q = r.query as Record<string, string>;
    const out = s.budgetFace.exportLedger(q["format"] === "csv" ? "csv" : "json", Number(q["days"] ?? 30));
    return reply.header("content-type", out.content_type)
      .header("content-disposition", `attachment; filename="nexuscore-ledger.${q["format"] === "csv" ? "csv" : "json"}"`)
      .send(out.body);
  });
}
