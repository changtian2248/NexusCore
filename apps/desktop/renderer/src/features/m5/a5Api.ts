/**
 * A5 设置界面 REST 客户端：实例 / 供应商 / 凭据 / 账号额度 / 模型目录 /
 * 有效配置 / 连接测试 / 原生资产 / 全局默认 / 登录。
 *
 * - 响应一律按 @nexuscore/contracts 的 schema 校验。A4 拉目录写过一个非法
 *   的 source 枚举，服务端不校验出站就一直没暴露——客户端校验就是为了让
 *   这种错在第一时间炸出来，而不是画出一页似是而非的东西。
 * - 明文 Key 只出现在写入请求体里。调用方拿到响应后必须立刻清掉输入框，
 *   这里不缓存、不记日志。
 */
import { apiErrors, apiLabel } from "../../i18n/apiLabels.js";
import {
  authImportPlanSchema,
  authProbeViewSchema,
  changeImpactSchema,
  ccHahaImportPreviewSchema,
  ccHahaImportResultSchema,
  connectionTestResultSchema,
  credentialPropagationSchema,
  effectiveConfigViewSchema,
  executorInstanceViewSchema,
  globalDefaultsSchema,
  harnessDescriptorSchema,
  instanceCapabilitiesSchema,
  loginAttemptViewSchema,
  managedConfigPlanViewSchema,
  managedConfigVersionSchema,
  memberInstanceBindingSchema,
  modelCatalogViewSchema,
  nativeAssetsViewSchema,
  nativeImportPlanSchema,
  nativeImportResultSchema,
  providerViewSchema,
  quotaPoolSupplySchema,
  quotaPoolViewSchema,
  subscriptionAccountViewSchema,
  terminalCommandViewSchema,
  vaultStateSchema,
} from "@nexuscore/contracts";
import type {
  AuthImportPlan,
  AuthProbeView,
  ChangeImpact,
  CcHahaImportPreview,
  CcHahaImportResult,
  ConnectionTestResult,
  ConnectionTestTier,
  CreateInstanceBody,
  CreateProviderBody,
  EffectiveConfigView,
  ExecutorInstanceView,
  GlobalDefaults,
  HarnessAuthMethod,
  HarnessDescriptor,
  HarnessModelSupportView as HarnessModelSupport,
  HarnessNativeSupportView as HarnessNativeSupport,
  HarnessProviderSupportView as HarnessProviderSupport,
  InstanceCapabilities,
  LoginAttemptView,
  ManagedConfigPlanView,
  MemberInstanceBinding,
  ModelCatalogView,
  NativeAssetsView,
  NativeImportPlan,
  NativeImportResult,
  PatchInstanceBody,
  PatchProviderBody,
  ProviderView,
  QuotaPoolSupply,
  QuotaPoolView,
  SubscriptionAccountView,
  SubscriptionQuotaWindow,
  TerminalCommandView,
  VaultState,
} from "@nexuscore/contracts";
import { ApiError } from "../../lib/api.js";
import { m5Request, type M5Fetch, type M5RequestOptions } from "./api.js";
import { commonText } from "../../i18n/common.js";
import { fetchWithLocale } from "../../i18n/locale.js";

const defaultFetch: M5Fetch = (input, init) => fetchWithLocale(input, init);
const seg = (value: string): string => encodeURIComponent(value);

interface SchemaLike<T> {
  safeParse(input: unknown):
    | { readonly success: true; readonly data: T }
    | { readonly success: false; readonly error: { readonly issues: ReadonlyArray<{ readonly path: ReadonlyArray<string | number>; readonly message: string }> } };
}

function parse<T>(schema: SchemaLike<T>, raw: unknown, label: string, status: number): T {
  const result = schema.safeParse(raw);
  if (!result.success) {
    const detail = result.error.issues
      .slice(0, 3)
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join(commonText.semi);
    throw new ApiError({
      code: "NXC-CLIENT-BAD_RESPONSE",
      message: apiErrors.badContract(label, detail),
      hint: apiLabel("前端和后端的契约版本可能对不上（packages/contracts）"),
      status,
    });
  }
  return result.data;
}

function field(raw: unknown, name: string, label: string, status: number): unknown {
  if (typeof raw !== "object" || raw === null || !(name in raw)) {
    throw new ApiError({ code: "NXC-CLIENT-BAD_RESPONSE", message: apiErrors.missingField(label, name), hint: null, status });
  }
  return (raw as Record<string, unknown>)[name];
}

export interface ProviderSupportView {
  readonly harnesses: readonly HarnessProviderSupport[];
  readonly configFields: readonly { readonly key: string; readonly label: string; readonly applies: string; readonly description: string | null }[];
}

export interface ModelSupportView {
  readonly harnesses: readonly HarnessModelSupport[];
  readonly native: readonly HarnessNativeSupport[];
}

export interface PatchResult<T> {
  readonly value: T;
  readonly impact: ChangeImpact | null;
  readonly notes: readonly string[];
  readonly raw: Record<string, unknown>;
}

export function createA5Api(fetchImpl: M5Fetch = defaultFetch) {
  const request = (path: string, options: M5RequestOptions = {}) => m5Request(fetchImpl, path, options);
  const get = async <T>(path: string, schema: SchemaLike<T>, label: string, name?: string): Promise<T> => {
    const response = await request(path);
    return parse(schema, name === undefined ? response.body : field(response.body, name, label, response.status), label, response.status);
  };
  const list = async <T>(path: string, schema: SchemaLike<T>, label: string, name: string): Promise<T[]> => {
    const response = await request(path);
    const raw = field(response.body, name, label, response.status);
    if (!Array.isArray(raw)) throw new ApiError({ code: "NXC-CLIENT-BAD_RESPONSE", message: apiErrors.notArray(label, name), hint: null, status: response.status });
    return raw.map((item, index) => parse(schema, item, `${label}[${index}]`, response.status));
  };
  const send = async <T>(path: string, method: "POST" | "PATCH" | "PUT" | "DELETE", body: unknown, schema: SchemaLike<T>, label: string, name?: string, timeoutMs?: number): Promise<T> => {
    const response = await request(path, { method, ...(body !== undefined ? { body } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
    return parse(schema, name === undefined ? response.body : field(response.body, name, label, response.status), label, response.status);
  };
  const raw = async (path: string, method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE" = "GET", body?: unknown, timeoutMs?: number): Promise<Record<string, unknown>> => {
    const response = await request(path, { method, ...(body !== undefined ? { body } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
    return (typeof response.body === "object" && response.body !== null ? response.body : {}) as Record<string, unknown>;
  };

  return {
    /* 声明与执行器 */
    async providerSupport(): Promise<ProviderSupportView> {
      const body = await raw("/api/v1/provider-support");
      return {
        harnesses: (body["harnesses"] ?? []) as HarnessProviderSupport[],
        configFields: (body["config_fields"] ?? []) as ProviderSupportView["configFields"],
      };
    },
    async modelSupport(): Promise<ModelSupportView> {
      const body = await raw("/api/v1/model-support");
      return {
        harnesses: (body["harnesses"] ?? []) as HarnessModelSupport[],
        native: (body["native"] ?? []) as HarnessNativeSupport[],
      };
    },
    listHarnesses: (): Promise<HarnessDescriptor[]> => list("/api/v1/harnesses", harnessDescriptorSchema, apiLabel("执行器"), "harnesses"),
    harnessCapabilities: (harness: string, slot?: string | null): Promise<InstanceCapabilities> =>
      get(`/api/v1/harnesses/${seg(harness)}/capabilities${slot ? `?slot=${seg(slot)}` : ""}`, instanceCapabilitiesSchema, apiLabel("执行器能力")),
    harnessModelCatalog: (harness: string): Promise<ModelCatalogView> =>
      get(`/api/v1/harnesses/${seg(harness)}/model-catalog`, modelCatalogViewSchema, apiLabel("模型目录")),

    /* 凭据库 */
    vault: (): Promise<VaultState> => get("/api/v1/credentials/vault", vaultStateSchema, apiLabel("凭据库")),
    vaultInitialize: (passphrase: string): Promise<VaultState> =>
      send("/api/v1/credentials/vault/initialize", "POST", { passphrase }, vaultStateSchema, apiLabel("凭据库")),
    vaultUnlock: (passphrase: string): Promise<VaultState> =>
      send("/api/v1/credentials/vault/unlock", "POST", { passphrase }, vaultStateSchema, apiLabel("凭据库")),
    vaultLock: (): Promise<VaultState> => send("/api/v1/credentials/vault/lock", "POST", {}, vaultStateSchema, apiLabel("凭据库")),

    /* 供应商 */
    listProviders: (): Promise<ProviderView[]> => list("/api/v1/providers", providerViewSchema, apiLabel("供应商"), "providers"),
    createProvider: (body: CreateProviderBody): Promise<ProviderView> =>
      send("/api/v1/providers", "POST", body, providerViewSchema, apiLabel("供应商"), "provider"),
    async patchProvider(id: string, body: PatchProviderBody): Promise<PatchResult<ProviderView>> {
      const response = await raw(`/api/v1/providers/${seg(id)}`, "PATCH", body);
      return patchResult(response, providerViewSchema, "provider", apiLabel("供应商"));
    },
    deleteProvider: (id: string) => raw(`/api/v1/providers/${seg(id)}`, "DELETE"),
    providerImpact: (id: string): Promise<ChangeImpact> =>
      get(`/api/v1/providers/${seg(id)}/impact`, changeImpactSchema, apiLabel("影响预览"), "impact"),
    putProviderCredential: (id: string, secret: string) =>
      send(`/api/v1/providers/${seg(id)}/credential`, "PUT", { secret }, credentialPropagationSchema, apiLabel("凭据传播")),
    clearProviderCredential: (id: string) =>
      send(`/api/v1/providers/${seg(id)}/credential`, "DELETE", undefined, credentialPropagationSchema, apiLabel("凭据传播")),
    importProviderCredential: (id: string, source: unknown) => raw(`/api/v1/providers/${seg(id)}/credential/import`, "POST", { source }),
    ccHahaImportPreview: (path?: string): Promise<CcHahaImportPreview> =>
      send("/api/v1/providers/import/cc-haha/preview", "POST", path ? { path } : {}, ccHahaImportPreviewSchema, apiLabel("导入预览")),
    ccHahaImport: (body: { path?: string; source_ids: string[]; include_keys: boolean }): Promise<CcHahaImportResult> =>
      send("/api/v1/providers/import/cc-haha", "POST", body, ccHahaImportResultSchema, apiLabel("导入预览")),
    async fetchProviderModels(id: string): Promise<{ provider: ProviderView; fetched: number; note: string }> {
      const body = await raw(`/api/v1/providers/${seg(id)}/models/fetch`, "POST", {}, 30_000);
      return {
        provider: parse(providerViewSchema, body["provider"], apiLabel("供应商"), 200),
        fetched: typeof body["fetched"] === "number" ? body["fetched"] : 0,
        note: typeof body["note"] === "string" ? body["note"] : "",
      };
    },

    /* 实例 */
    listInstances: (): Promise<ExecutorInstanceView[]> => list("/api/v1/instances", executorInstanceViewSchema, apiLabel("实例"), "instances"),
    createInstance: (body: CreateInstanceBody): Promise<ExecutorInstanceView> =>
      send("/api/v1/instances", "POST", body, executorInstanceViewSchema, apiLabel("实例"), "instance"),
    async patchInstance(id: string, body: PatchInstanceBody): Promise<PatchResult<ExecutorInstanceView>> {
      const response = await raw(`/api/v1/instances/${seg(id)}`, "PATCH", body);
      return patchResult(response, executorInstanceViewSchema, "instance", apiLabel("实例"));
    },
    cloneInstance: (id: string, name: string, providerId?: string): Promise<ExecutorInstanceView> =>
      send(`/api/v1/instances/${seg(id)}/clone`, "POST", { name, ...(providerId ? { provider_id: providerId } : {}) }, executorInstanceViewSchema, apiLabel("实例"), "instance"),
    deleteInstance: (id: string) => raw(`/api/v1/instances/${seg(id)}`, "DELETE"),
    instanceImpact: (id: string): Promise<ChangeImpact> =>
      get(`/api/v1/instances/${seg(id)}/impact`, changeImpactSchema, apiLabel("影响预览"), "impact"),
    putInstanceCredential: (id: string, secret: string) =>
      send(`/api/v1/instances/${seg(id)}/credential`, "PUT", { secret }, credentialPropagationSchema, apiLabel("凭据传播")),
    clearInstanceCredential: (id: string) =>
      send(`/api/v1/instances/${seg(id)}/credential`, "DELETE", undefined, credentialPropagationSchema, apiLabel("凭据传播")),
    importInstanceCredential: (id: string, source: unknown) => raw(`/api/v1/instances/${seg(id)}/credential/import`, "POST", { source }),
    instanceCapabilities: (id: string): Promise<InstanceCapabilities> =>
      get(`/api/v1/instances/${seg(id)}/capabilities`, instanceCapabilitiesSchema, apiLabel("实例能力")),
    instanceModelCatalog: (id: string): Promise<ModelCatalogView> =>
      get(`/api/v1/instances/${seg(id)}/model-catalog`, modelCatalogViewSchema, apiLabel("模型目录")),
    effectiveConfig: (id: string): Promise<EffectiveConfigView> =>
      get(`/api/v1/instances/${seg(id)}/effective-config`, effectiveConfigViewSchema, apiLabel("有效配置")),
    connectionTest: (id: string, tier: ConnectionTestTier, confirm = false, model?: string): Promise<ConnectionTestResult> =>
      send(`/api/v1/instances/${seg(id)}/connection-test`, "POST",
        { tier, ...(confirm ? { confirm_real_call: true } : {}), ...(model ? { model } : {}) },
        connectionTestResultSchema, apiLabel("连接测试"), undefined, tier === "real_call" && confirm ? 200_000 : 30_000),
    terminalCommand: (id: string): Promise<TerminalCommandView> =>
      get(`/api/v1/instances/${seg(id)}/terminal-command`, terminalCommandViewSchema, apiLabel("终端命令")),
    createInstanceSession: (id: string, body: Record<string, unknown>) => raw(`/api/v1/instances/${seg(id)}/sessions`, "POST", body),

    /* 受管配置 */
    managedConfig: (id: string): Promise<ManagedConfigPlanView> =>
      get(`/api/v1/instances/${seg(id)}/managed-config`, managedConfigPlanViewSchema, apiLabel("受管配置")),
    applyManagedConfig: (id: string, body: Record<string, unknown> = {}) =>
      raw(`/api/v1/instances/${seg(id)}/managed-config/apply`, "POST", body),
    configHistory: (id: string) => list(`/api/v1/instances/${seg(id)}/managed-config/history`, managedConfigVersionSchema, apiLabel("配置历史"), "versions"),
    rollbackConfig: (id: string, version?: number) =>
      raw(`/api/v1/instances/${seg(id)}/managed-config/rollback`, "POST", version === undefined ? {} : { version }),

    /* 登录（A6 状态机，界面只显示和轮询） */
    async authMethods(harness: string): Promise<HarnessAuthMethod[]> {
      const body = await raw(`/api/v1/harnesses/${seg(harness)}/auth-methods`);
      return (body["methods"] ?? []) as HarnessAuthMethod[];
    },
    authProbe: (id: string): Promise<AuthProbeView> => get(`/api/v1/instances/${seg(id)}/auth-probe`, authProbeViewSchema, apiLabel("登录态")),
    startLogin: (id: string, methodId: string): Promise<LoginAttemptView> =>
      send(`/api/v1/instances/${seg(id)}/login`, "POST", { method_id: methodId }, loginAttemptViewSchema, apiLabel("登录尝试"), "attempt"),
    loginAttempt: (id: string): Promise<LoginAttemptView> =>
      get(`/api/v1/login-attempts/${seg(id)}`, loginAttemptViewSchema, apiLabel("登录尝试"), "attempt"),
    cancelLogin: (id: string): Promise<LoginAttemptView> =>
      send(`/api/v1/login-attempts/${seg(id)}/cancel`, "POST", {}, loginAttemptViewSchema, apiLabel("登录尝试"), "attempt"),
    authImportPlan: (id: string, sourcePath: string): Promise<AuthImportPlan> =>
      send(`/api/v1/instances/${seg(id)}/auth-import/plan`, "POST", { source_path: sourcePath }, authImportPlanSchema, apiLabel("登录导入预览"), "plan"),
    authImportConfirm: (planId: string, paths: string[], overwrite: boolean) =>
      raw(`/api/v1/auth-import/${seg(planId)}/confirm`, "POST", { relative_paths: paths, overwrite }),

    /* 原生资产 */
    nativeAssets: (id: string, workspace?: string): Promise<NativeAssetsView> =>
      get(`/api/v1/instances/${seg(id)}/native-assets${workspace ? `?workspace=${seg(workspace)}` : ""}`, nativeAssetsViewSchema, apiLabel("原生资产")),
    nativeImportPlan: (id: string, sourcePath: string): Promise<NativeImportPlan> =>
      send(`/api/v1/instances/${seg(id)}/native-assets/import/plan`, "POST", { source_path: sourcePath }, nativeImportPlanSchema, apiLabel("导入预览"), "plan"),
    nativeImportConfirm: (planId: string, paths: string[], overwrite: boolean): Promise<NativeImportResult> =>
      send(`/api/v1/native-import/${seg(planId)}/confirm`, "POST", { relative_paths: paths, overwrite }, nativeImportResultSchema, apiLabel("导入结果")),

    /* 账号与额度池 */
    listAccounts: (): Promise<SubscriptionAccountView[]> => list("/api/v1/subscription-accounts", subscriptionAccountViewSchema, apiLabel("订阅账号"), "accounts"),
    createAccount: (body: { name: string; harness: string; account_hint?: string | null; plan?: string | null; quota_pool_id?: string | null; windows?: SubscriptionQuotaWindow[] }): Promise<SubscriptionAccountView> =>
      send("/api/v1/subscription-accounts", "POST", body, subscriptionAccountViewSchema, apiLabel("订阅账号"), "account"),
    patchAccount: (id: string, body: Record<string, unknown>): Promise<SubscriptionAccountView> =>
      send(`/api/v1/subscription-accounts/${seg(id)}`, "PATCH", body, subscriptionAccountViewSchema, apiLabel("订阅账号"), "account"),
    deleteAccount: (id: string) => raw(`/api/v1/subscription-accounts/${seg(id)}`, "DELETE"),
    listQuotaPools: (): Promise<QuotaPoolView[]> => list("/api/v1/quota-pools", quotaPoolViewSchema, apiLabel("额度池"), "pools"),
    createQuotaPool: (name: string, note?: string | null): Promise<QuotaPoolView> =>
      send("/api/v1/quota-pools", "POST", { name, ...(note !== undefined ? { note } : {}) }, quotaPoolViewSchema, apiLabel("额度池"), "pool"),
    deleteQuotaPool: (id: string) => raw(`/api/v1/quota-pools/${seg(id)}`, "DELETE"),
    quotaPoolSupply: (id: string): Promise<QuotaPoolSupply> => get(`/api/v1/quota-pools/${seg(id)}/supply`, quotaPoolSupplySchema, apiLabel("额度池供给")),

    /* 全局默认与成员 */
    globalDefaults: (): Promise<GlobalDefaults> => get("/api/v1/settings/defaults", globalDefaultsSchema, apiLabel("全局默认"), "defaults"),
    patchGlobalDefaults: (body: Partial<GlobalDefaults>): Promise<GlobalDefaults> =>
      send("/api/v1/settings/defaults", "PATCH", body, globalDefaultsSchema, apiLabel("全局默认"), "defaults"),
    memberInstance: (memberId: string): Promise<MemberInstanceBinding> =>
      get(`/api/v1/team-members/${seg(memberId)}/instance`, memberInstanceBindingSchema, apiLabel("成员实例")),
    bindMemberInstance: (memberId: string, instanceId: string): Promise<MemberInstanceBinding> =>
      send(`/api/v1/team-members/${seg(memberId)}/instance`, "PUT", { instance_id: instanceId }, memberInstanceBindingSchema, apiLabel("成员实例")),
    unbindMemberInstance: (memberId: string): Promise<MemberInstanceBinding> =>
      send(`/api/v1/team-members/${seg(memberId)}/instance`, "DELETE", undefined, memberInstanceBindingSchema, apiLabel("成员实例")),
  };
}

function patchResult<T>(response: Record<string, unknown>, schema: SchemaLike<T>, name: string, label: string): PatchResult<T> {
  const impactRaw = response["impact"];
  let impact: ChangeImpact | null = null;
  if (impactRaw !== undefined && impactRaw !== null) {
    const parsed = changeImpactSchema.safeParse(impactRaw);
    impact = parsed.success ? parsed.data : null;
  }
  const notes = Array.isArray(response["notes"]) ? (response["notes"] as unknown[]).filter((n): n is string => typeof n === "string") : [];
  return { value: parse(schema, response[name] ?? response, label, 200), impact, notes, raw: response };
}

export type A5Api = ReturnType<typeof createA5Api>;
export const a5Api: A5Api = createA5Api();
