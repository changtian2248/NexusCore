import {
  ERROR_CODES,
  HARNESS_PROVIDER_SUPPORT,
  providerConfigFields,
  providerSupportView,
  secretFieldDeclarations,
  applyManagedConfigBodySchema,
  cloneInstanceBodySchema,
  createInstanceBodySchema,
  ccHahaImportBodySchema,
  ccHahaImportPreviewBodySchema,
  ccHahaImportPreviewSchema,
  ccHahaImportResultSchema,
  createProviderBodySchema,
  createQuotaPoolBodySchema,
  createSubscriptionAccountBodySchema,
  credentialImportBodySchema,
  patchInstanceBodySchema,
  patchProviderBodySchema,
  patchSubscriptionAccountBodySchema,
  putCredentialBodySchema,
  vaultPassphraseBodySchema,
  bindSessionInstanceBodySchema,
  createInstanceSessionBodySchema,
  rollbackManagedConfigBodySchema,
} from "@nexuscore/contracts";
import type { FastifyInstance } from "fastify";
import type { Store } from "../db.js";
import type { CredentialService } from "../credentials/service.js";
import { HttpError } from "../errors.js";
import type { SessionRuntime } from "../runtime.js";
import type { ProviderService } from "./service.js";
import { loc } from "@nexuscore/contracts";
import { currentLocale } from "../locale.js";

/**
 * A4 的 API。放在功能目录里，http.ts 只加一行注册——并行四条线都在
 * routes.ts 上加东西的话合并必撞。
 *
 * 鉴权靠 registerRoutes 先装的 /api/ 钩子（本文件在它之后注册，
 * 和 /api/v1/runtime 同一个道理）。会话凭据在钩子那层就进不来，
 * 这些全是 owner 端点。
 *
 * 请求体里可能有明文 Key，所以这里绝不记 body，校验错误也只回字段路径。
 */

export function parseBody<T>(
  schema: { safeParse: (body: unknown) => { success: true; data: T } | { success: false; error: { issues: { path: (string | number)[]; message: string }[] } } },
  body: unknown,
): T {
  const parsed = schema.safeParse(body ?? {});
  if (!parsed.success) {
    throw new HttpError(
      ERROR_CODES.VALIDATION_INVALID_REQUEST,
      loc("请求体不合法", "Invalid request body"),
      parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("；"),
    );
  }
  return parsed.data;
}

export function registerProviderRoutes(
  app: FastifyInstance,
  providers: ProviderService,
  credentials: CredentialService,
  runtime: SessionRuntime,
  store?: Store,
): void {
  /* 凭据库 */
  app.get("/api/v1/credentials/vault", async () => credentials.state());
  app.post("/api/v1/credentials/vault/initialize", async (request) =>
    credentials.initialize(parseBody(vaultPassphraseBodySchema, request.body).passphrase),
  );
  app.post("/api/v1/credentials/vault/unlock", async (request) =>
    credentials.unlock(parseBody(vaultPassphraseBodySchema, request.body).passphrase),
  );
  app.post("/api/v1/credentials/vault/lock", async () => credentials.lock());

  /* 声明：设置页按它画表单、按它说清每家能配什么 */
  app.get("/api/v1/provider-support", async () => ({
    harnesses: Object.values(HARNESS_PROVIDER_SUPPORT).map((support) => providerSupportView(support, currentLocale())),
    config_fields: providerConfigFields(currentLocale()),
    secret_fields: secretFieldDeclarations(currentLocale()),
  }));

  /* 供应商 */
  app.get("/api/v1/providers", async () => ({ providers: providers.listProviders() }));
  app.post("/api/v1/providers", async (request, reply) => {
    const provider = providers.createProvider(parseBody(createProviderBodySchema, request.body));
    return reply.status(201).send({ provider });
  });
  app.post("/api/v1/providers/import/cc-haha/preview", async (request) =>
    ccHahaImportPreviewSchema.parse(providers.previewCcHahaProviders(parseBody(ccHahaImportPreviewBodySchema, request.body).path)),
  );
  app.post("/api/v1/providers/import/cc-haha", async (request) =>
    ccHahaImportResultSchema.parse(providers.importCcHahaProviders(parseBody(ccHahaImportBodySchema, request.body))),
  );
  app.get<{ Params: { id: string } }>("/api/v1/providers/:id", async (request) => ({
    provider: providers.getProvider(request.params.id),
  }));
  app.get<{ Params: { id: string } }>("/api/v1/providers/:id/impact", async (request) => ({
    impact: providers.providerImpact(request.params.id),
  }));
  app.patch<{ Params: { id: string } }>("/api/v1/providers/:id", async (request) =>
    providers.patchProvider(request.params.id, parseBody(patchProviderBodySchema, request.body)),
  );
  app.delete<{ Params: { id: string } }>("/api/v1/providers/:id", async (request) =>
    providers.deleteProvider(request.params.id),
  );
  app.put<{ Params: { id: string } }>("/api/v1/providers/:id/credential", async (request) =>
    providers.putProviderCredential(
      request.params.id,
      parseBody(putCredentialBodySchema, request.body).secret,
    ),
  );
  app.post<{ Params: { id: string } }>("/api/v1/providers/:id/credential/import", async (request) =>
    providers.importProviderCredential(
      request.params.id,
      parseBody(credentialImportBodySchema, request.body).source,
    ),
  );
  app.post<{ Params: { id: string } }>("/api/v1/providers/:id/models/fetch", async (request) =>
    providers.fetchProviderModels(request.params.id),
  );
  app.delete<{ Params: { id: string } }>("/api/v1/providers/:id/credential", async (request) =>
    providers.clearProviderCredential(request.params.id),
  );
  app.put<{ Params: { id: string } }>("/api/v1/providers/:id/proxy-credential", async (request) =>
    providers.putProviderProxyCredential(
      request.params.id,
      parseBody(putCredentialBodySchema, request.body).secret,
    ),
  );
  app.post<{ Params: { id: string } }>("/api/v1/providers/:id/proxy-credential/import", async (request) =>
    providers.importProviderProxyCredential(
      request.params.id,
      parseBody(credentialImportBodySchema, request.body).source,
    ),
  );
  app.delete<{ Params: { id: string } }>("/api/v1/providers/:id/proxy-credential", async (request) =>
    providers.clearProviderProxyCredential(request.params.id),
  );

  /* 实例 */
  app.get("/api/v1/instances", async () => ({ instances: providers.listInstances() }));
  app.post("/api/v1/instances", async (request, reply) => {
    const instance = providers.createInstance(parseBody(createInstanceBodySchema, request.body));
    return reply.status(201).send({ instance });
  });
  app.get<{ Params: { id: string } }>("/api/v1/instances/:id", async (request) => ({
    instance: providers.getInstance(request.params.id),
  }));
  app.patch<{ Params: { id: string } }>("/api/v1/instances/:id", async (request) =>
    providers.patchInstance(request.params.id, parseBody(patchInstanceBodySchema, request.body)),
  );
  app.post<{ Params: { id: string } }>("/api/v1/instances/:id/clone", async (request, reply) => {
    const body = parseBody(cloneInstanceBodySchema, request.body);
    return reply.status(201).send({ instance: providers.cloneInstance(request.params.id, body.name, body.provider_id) });
  });
  app.delete<{ Params: { id: string } }>("/api/v1/instances/:id", async (request) =>
    providers.deleteInstance(request.params.id),
  );
  app.put<{ Params: { id: string } }>("/api/v1/instances/:id/credential", async (request) =>
    providers.putInstanceCredential(request.params.id, parseBody(putCredentialBodySchema, request.body).secret),
  );
  app.post<{ Params: { id: string } }>("/api/v1/instances/:id/credential/import", async (request) =>
    providers.importInstanceCredential(
      request.params.id,
      parseBody(credentialImportBodySchema, request.body).source,
    ),
  );
  app.delete<{ Params: { id: string } }>("/api/v1/instances/:id/credential", async (request) =>
    providers.clearInstanceCredential(request.params.id),
  );
  app.put<{ Params: { id: string } }>("/api/v1/instances/:id/proxy-credential", async (request) =>
    providers.putInstanceProxyCredential(
      request.params.id,
      parseBody(putCredentialBodySchema, request.body).secret,
    ),
  );
  app.post<{ Params: { id: string } }>("/api/v1/instances/:id/proxy-credential/import", async (request) =>
    providers.importInstanceProxyCredential(
      request.params.id,
      parseBody(credentialImportBodySchema, request.body).source,
    ),
  );
  app.delete<{ Params: { id: string } }>("/api/v1/instances/:id/proxy-credential", async (request) =>
    providers.clearInstanceProxyCredential(request.params.id),
  );
  app.get<{ Params: { id: string } }>("/api/v1/instances/:id/impact", async (request) => ({
    impact: providers.impactOfInstances([request.params.id]),
  }));
  app.get<{ Params: { id: string } }>("/api/v1/instances/:id/quota-pool", async (request) => {
    const poolId = providers.quotaPoolForInstance(request.params.id);
    return { instance_id: request.params.id, quota_pool_id: poolId, supply: poolId === null ? null : providers.quotaPoolSupply(poolId) };
  });

  /* 受管配置 */
  app.get<{ Params: { id: string } }>("/api/v1/instances/:id/managed-config", async (request) =>
    providers.managedConfigPlan(request.params.id),
  );
  app.post<{ Params: { id: string } }>("/api/v1/instances/:id/managed-config/apply", async (request) => {
    const body = parseBody(applyManagedConfigBodySchema, request.body);
    return providers.applyManagedConfig(request.params.id, body);
  });
  app.get<{ Params: { id: string } }>("/api/v1/instances/:id/managed-config/history", async (request) => ({
    versions: providers.configHistory(request.params.id),
  }));
  app.post<{ Params: { id: string } }>("/api/v1/instances/:id/managed-config/rollback", async (request) => {
    const body = parseBody(rollbackManagedConfigBodySchema, request.body);
    return providers.rollbackConfig(request.params.id, body.version, body.confirm);
  });

  /* 用实例开会话 / 绑定 */
  app.post<{ Params: { id: string } }>("/api/v1/instances/:id/sessions", async (request, reply) => {
    const instance = providers.getInstance(request.params.id);
    const body = parseBody(createInstanceSessionBodySchema, request.body);
    const session = await runtime.createSession(
      {
        harness: instance.harness,
        ...(body.title !== undefined ? { title: body.title } : {}),
        // model 显式 null：适配器的写死默认（grok-4.7 之类）不该盖掉供应商的模型，
        // 真正的模型在轮次开始时由实例层算。
        model: body.model ?? null,
        effort: body.effort ?? instance.defaults.effort,
        permission_mode: body.permission_mode ?? instance.defaults.permission_preset,
        // 实例默认是主人在设置里显式定的（界面弹过确认），沿用它不用每建一个
        // 会话再确认一次；这次请求显式选的完全放行仍要带确认。
        confirm_full_access: body.confirm_full_access ?? (body.permission_mode == null ? true : undefined),
        workspace_path: body.workspace_path ?? null,
        harness_slot: instance.slot,
        harness_profile: instance.profile,
      },
      { allowNotConfigured: true },
    );
    try {
      providers.bindSession(session.id, instance.id);
    } catch (error) {
      if (store) {
        try {
          store.deleteSessionData(session.id);
          store.deleteSession(session.id);
        } catch {
          // 清理失败不盖住原始绑定错误。
        }
      }
      throw error;
    }
    return reply.status(201).send({ session, instance_id: instance.id });
  });
  app.put<{ Params: { id: string } }>("/api/v1/sessions/:id/instance", async (request) => {
    const body = parseBody(bindSessionInstanceBodySchema, request.body);
    return providers.bindSession(request.params.id, body.instance_id);
  });
  app.delete<{ Params: { id: string } }>("/api/v1/sessions/:id/instance", async (request) =>
    providers.unbindSession(request.params.id),
  );
  app.get<{ Params: { id: string } }>("/api/v1/sessions/:id/instance", async (request) => ({
    session_id: request.params.id,
    instance_id: providers.instanceForSession(request.params.id),
  }));

  /* 订阅账号与额度池 */
  app.get("/api/v1/subscription-accounts", async () => ({ accounts: providers.listSubscriptionAccounts() }));
  app.post("/api/v1/subscription-accounts", async (request, reply) => {
    const account = providers.createSubscriptionAccount(
      parseBody(createSubscriptionAccountBodySchema, request.body),
    );
    return reply.status(201).send({ account });
  });
  app.patch<{ Params: { id: string } }>("/api/v1/subscription-accounts/:id", async (request) => ({
    account: providers.patchSubscriptionAccount(
      request.params.id,
      parseBody(patchSubscriptionAccountBodySchema, request.body) as Record<string, unknown>,
    ),
  }));
  app.delete<{ Params: { id: string } }>("/api/v1/subscription-accounts/:id", async (request) =>
    providers.deleteSubscriptionAccount(request.params.id),
  );
  app.get("/api/v1/quota-pools", async () => ({ pools: providers.listQuotaPools() }));
  app.post("/api/v1/quota-pools", async (request, reply) => {
    const body = parseBody(createQuotaPoolBodySchema, request.body);
    return reply.status(201).send({ pool: providers.createQuotaPool(body.name, body.note ?? null) });
  });
  app.get<{ Params: { id: string } }>("/api/v1/quota-pools/:id", async (request) => ({
    pool: providers.getQuotaPool(request.params.id),
  }));
  app.get<{ Params: { id: string } }>("/api/v1/quota-pools/:id/supply", async (request) =>
    providers.quotaPoolSupply(request.params.id),
  );
  app.delete<{ Params: { id: string } }>("/api/v1/quota-pools/:id", async (request) =>
    providers.deleteQuotaPool(request.params.id),
  );
}
