import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  ERROR_CODES,
  HARNESS_PROVIDER_SUPPORT,
  authMethodsFor,
  officialSubscriptionProviderId,
  type ChangeImpact,
  type CreateInstanceBody,
  type CreateProviderBody,
  type CredentialImportBody,
  type DriftResolution,
  type ExecutorInstanceView,
  type InstanceHome,
  type InstanceRunContext,
  type ManagedConfigPlanView,
  type PatchInstanceBody,
  type PatchProviderBody,
  type ProviderView,
  type QuotaPoolSupply,
  type QuotaPoolView,
  type SubscriptionQuotaWindow,
  type SubscriptionAccountView,
} from "@nexuscore/contracts";
import { declaredEnvProblem, proxyEnv } from "../adapters/child-env.js";
import type { CredentialService } from "../credentials/service.js";
import type { Store } from "../db.js";
import { HttpError } from "../errors.js";
import { gateExecution } from "../security/execution-policy.js";
import {
  redactConfigText,
  sha256,
  unifiedDiff,
  writeFilesWithRollback,
  type FaultInjector,
  type FileWrite,
} from "./managed-config.js";
import { effectiveModel, extractExternalChanges, generateNativeConfig, isMinimaxEndpoint, mcodeModelRef, mcodeProviderSlug, providerNativeId } from "./native-config.js";
import { ensureProviderSchema } from "./schema.js";
import { defaultCcHahaProvidersPath, parseCcHahaProviders, type CcHahaImportPreview } from "./cc-haha-import.js";
import { scanYamlKeys, yamlProblems } from "./yaml-lite.js";
import { loc, type LocalizedText } from "@nexuscore/contracts";
import { localized } from "../locale.js";

/**
 * 供应商 / 实例 / 订阅账号 / 受管配置服务（A4）。
 *
 * 这一包的题眼是青柠那句「别让我分开去各个配」：供应商得是真对象，
 * 保存之后真的传递到执行器。传递那一段在 `prepareSessionRun`——会话绑了
 * 实例，轮次开始前这里把供应商、凭据、受管 home 组装成运行上下文交给
 * 适配器，子进程收到的 env 和配置文件里查得到。服务层有 API 但模型
 * 用不上，正是上一轮的病，这里不重犯。
 *
 * 没验过的注入路径明确拒绝（现在只剩 Codex 的自定义端点），
 * 不悄悄忽略配置然后跑到官方端点上。Hermes 和 DSH 在第六阶段
 * 都找到不破规矩的官方路径并真跑通了。
 */

export const CONFIG_HISTORY_KEEP = 30;

/**
 * 工具自己播种的块不算用户漂移。Hermes 首跑会往 config.yaml 追加
 * plugins / _default_plugins_installed（第六阶段真测：第二轮直接
 * 被漂移闸拦死）。哈希前把这两段摘掉；用户改供应商、模型、记忆
 * 或任何别的键，漂移照样发现。
 */
export function configHash(harness: string, content: string): string {
  if (harness !== "hermes") return sha256(content);
  const kept: string[] = [];
  let skipping = false;
  for (const line of content.split("\n")) {
    if (/^(plugins|_default_plugins_installed):/.test(line)) { skipping = true; continue; }
    if (skipping && /^(\s|#|$)/.test(line)) continue;
    skipping = false;
    kept.push(line);
  }
  return sha256(kept.join("\n").replace(/\n*$/,"\n"));
}

/** 官方订阅种子。dsh/Hermes 没有订阅概念，不给它们编一个。 */
const OFFICIAL_SUBSCRIPTIONS: { harness: string; name: LocalizedText }[] = [
  { harness: "codex", name: loc("ChatGPT 官方订阅", "ChatGPT official subscription") },
  { harness: "claude-code", name: loc("Claude 官方订阅", "Claude official subscription") },
  { harness: "cc-haha", name: loc("cc-haha 自己的订阅", "cc-haha's own subscription") },
  { harness: "mcode", name: loc("MiniMax 官方账号", "MiniMax official account") },
  { harness: "antigravity", name: loc("Google 账号", "Google account") },
];

interface ProviderRow {
  id: string;
  name: string;
  protocol: string;
  base_url: string | null;
  auth_type: string;
  credential_ref: string | null;
  models_json: string;
  models_fetched_at: string | null;
  default_model: string | null;
  harness_scope_json: string;
  request_overrides_json: string;
  official: number;
  official_harness: string | null;
  created_at: string;
  updated_at: string;
}

interface InstanceRow {
  id: string;
  name: string;
  harness: string;
  slot: string | null;
  provider_id: string;
  credential_ref: string | null;
  profile: string | null;
  defaults_json: string;
  quota_pool_id: string | null;
  subscription_account_id: string | null;
  enabled: number;
  home_json: string;
  declared_env_json: string;
  request_overrides_json: string;
  origin: string;
  created_at: string;
  updated_at: string;
}

const EMPTY_OVERRIDES = { timeout_ms: null, retries: null, proxy: null, proxy_credential_ref: null as string | null };

function definedOnly<T extends Record<string, unknown>>(value: T | undefined): { [K in keyof T]?: NonNullable<T[K]> | null } {
  return Object.fromEntries(Object.entries(value ?? {}).filter(([, v]) => v !== undefined)) as never;
}

function parseJson<T>(text: string, fallback: T): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/** URL 校验。Base URL 里带用户名密码一律拒绝——那等于把秘密写进数据库和日志。 */
function checkUrl(raw: string | null | undefined, label: string): string | null {
  if (raw === null || raw === undefined || raw.trim() === "") return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new HttpError(ERROR_CODES.PROVIDER_INVALID, loc(`${label} 不是合法 URL`, `${label} isn't a valid URL`), loc("形如 https://api.example.com/v1", "Something like https://api.example.com/v1"));
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new HttpError(ERROR_CODES.PROVIDER_INVALID, loc(`${label} 只认 http/https`, `${label} only accepts http/https`), null);
  }
  if (url.username !== "" || url.password !== "") {
    throw new HttpError(
      ERROR_CODES.PROVIDER_INVALID,
      loc(`${label} 里不能带用户名密码`, `${label} must not carry a username and password`),
      loc("Base URL 会进数据库、日志和 diff，凭据请走凭据录入；代理认证请走 proxy-credential 通道（或在 proxy URL 里由服务端自动剥离入库）。", "Base URLs end up in the database, logs, and diffs, so put credentials in the vault; authenticated proxies go through the proxy-credential channel (or are stripped into the vault automatically when supplied on request_overrides.proxy)."),
    );
  }
  return raw.trim().replace(/\/+$/, "");
}

/**
 * 代理 URL 解析与剥离（认证代理正式通道）：
 * 允许传入 http(s)://user:pass@host:port，但绝不把 user/pass 落入数据库、日志或 diff。
 * 返回的 `url` 不含凭据，`authSecret`（`username:password`）由调用方立刻送进凭据库，
 * 仅在启动子进程那一刻通过 `injectProxyAuth` 在内存中拼回并注入 env。
 */
export function splitProxyUrl(
  raw: string | null | undefined,
  label: string,
): { url: string | null; authSecret: string | null } {
  if (raw === null || raw === undefined || raw.trim() === "") {
    return { url: null, authSecret: null };
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new HttpError(
      ERROR_CODES.PROVIDER_INVALID,
      loc(`${label} 不是合法 URL`, `${label} isn't a valid URL`),
      loc("形如 http://proxy.example.com:3128", "Something like http://proxy.example.com:3128"),
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new HttpError(
      ERROR_CODES.PROVIDER_INVALID,
      loc(`${label} 只认 http/https`, `${label} only accepts http/https`),
      null,
    );
  }
  const hasAuth = parsed.username !== "" || parsed.password !== "";
  let authSecret: string | null = null;
  if (hasAuth) {
    let user = parsed.username;
    let pass = parsed.password;
    try {
      user = decodeURIComponent(parsed.username);
    } catch { /* 保留原始编码 */ }
    try {
      pass = decodeURIComponent(parsed.password);
    } catch { /* 保留原始编码 */ }
    authSecret = `${user}:${pass}`;
    parsed.username = "";
    parsed.password = "";
  }
  return { url: parsed.toString().replace(/\/+$/, ""), authSecret };
}

/** 仅在内存里把凭据库里的 username:password 拼回无认证代理 URL，供子进程 env 使用。 */
export function injectProxyAuth(proxy: string | null, secret: string | null): string | null {
  if (proxy === null || proxy === "") return null;
  if (secret === null || secret === "") return proxy;
  let parsed: URL;
  try {
    parsed = new URL(proxy);
  } catch {
    return proxy;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return proxy;
  const colon = secret.indexOf(":");
  const user = colon >= 0 ? secret.slice(0, colon) : secret;
  const pass = colon >= 0 ? secret.slice(colon + 1) : "";
  parsed.username = user;
  parsed.password = pass;
  return parsed.toString().replace(/\/+$/, "");
}

function sameOrigin(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return false;
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

function checkDeclaredEnv(env: Record<string, string> | undefined): Record<string, string> {
  for (const key of Object.keys(env ?? {})) {
    const problem = declaredEnvProblem(key);
    if (problem !== null) throw new HttpError(ERROR_CODES.PROVIDER_INVALID, problem, null);
  }
  return env ?? {};
}

export interface ProviderServiceOptions {
  now?: () => string;
  /** 测试接缝：往写入流水线里注入失败，验回滚是真的。 */
  fault?: FaultInjector;
}

export interface PreparedInstanceRun {
  context: InstanceRunContext;
  /** 轮次结束必须调：mcode 的物化密钥靠它 scrub。 */
  dispose(): void;
}

export class ProviderService {
  private readonly store: Store;
  private readonly dataDir: string;
  private readonly credentials: CredentialService;
  private readonly now: () => string;
  private readonly fault: FaultInjector | undefined;
  /** mcode 物化引用计数：同一实例并发轮次共用一份含密钥的配置，最后一个走时 scrub。 */
  private readonly materialized = new Map<string, { count: number; path: string; original: string }>();

  constructor(
    store: Store,
    dataDir: string,
    credentials: CredentialService,
    options: ProviderServiceOptions = {},
  ) {
    ensureProviderSchema(store);
    this.store = store;
    this.dataDir = dataDir;
    this.credentials = credentials;
    this.now = options.now ?? (() => new Date().toISOString());
    this.fault = options.fault;
    this.seedOfficial();
    this.scrubStaleMaterializedSecrets();
  }

  private seedOfficial(): void {
    const now = this.now();
    for (const seed of OFFICIAL_SUBSCRIPTIONS) {
      this.store.db
        .prepare(
          `INSERT OR IGNORE INTO providers
             (id, name, protocol, base_url, auth_type, credential_ref, models_json, default_model,
              harness_scope_json, request_overrides_json, official, official_harness, created_at, updated_at)
           VALUES (?, ?, 'official_subscription', NULL, 'oauth', NULL, '[]', NULL, ?, ?, 1, ?, ?, ?)`,
        )
        .run(
          officialSubscriptionProviderId(seed.harness),
          seed.name["zh-CN"],
          JSON.stringify([seed.harness]),
          JSON.stringify(EMPTY_OVERRIDES),
          seed.harness,
          now,
          now,
        );
    }
  }

  /* -------------------------------------------------------------- 供应商 */

  /** A13：只读探测 cc-haha 已有供应商，逐项预览，Key 只报有没有。 */
  previewCcHahaProviders(path?: string): CcHahaImportPreview {
    return parseCcHahaProviders(path ?? defaultCcHahaProvidersPath()).preview;
  }

  /**
   * A13：确认导入。服务端重新读文件（预览和确认之间文件可能变了，
   * 按 source_id 对不上就逐条报，不拿旧预览硬导），Key 直接进凭据库。
   * 同名同端点的跳过并说明，不覆盖用户已经配好的。
   */
  importCcHahaProviders(body: { path?: string | undefined; source_ids?: string[] | undefined; include_keys?: boolean | undefined }): {
    imported: ProviderView[];
    skipped: { source_id: string; name: string; reason: string }[];
    notes: string[];
  } {
    const { preview, parsed } = parseCcHahaProviders(body.path ?? defaultCcHahaProvidersPath());
    const wanted = body.source_ids ? new Set(body.source_ids) : null;
    const imported: ProviderView[] = [];
    const skipped: { source_id: string; name: string; reason: string }[] = [];
    const existing = this.listProviders();
    for (const c of parsed) {
      if (wanted && !wanted.has(c.source_id)) continue;
      if (!c.importable || c.protocol === null || c.base_url === null) {
        skipped.push({ source_id: c.source_id, name: c.name, reason: c.notes.join("；") || localized(loc("认不全", "Not recognized well enough")) });
        continue;
      }
      if (existing.some((e) => e.name === c.name && e.base_url === c.base_url)) {
        skipped.push({ source_id: c.source_id, name: c.name, reason: localized(loc("已经有一个同名同端点的供应商，没覆盖", "A provider with the same name and endpoint already exists, so it was not overwritten")) });
        continue;
      }
      try {
        const created = this.createProvider({
          name: c.name.slice(0, 120),
          protocol: c.protocol,
          base_url: c.base_url,
          auth_type: c.protocol === "local" && !c.has_key ? "none" : "api_key",
          ...(body.include_keys !== false && c.key ? { api_key: c.key } : {}),
          models: c.models.map((id) => ({ id, label: id, source: "user_entered" as const, context_tokens: null, max_output_tokens: null, multimodal: null, efforts: [] })),
          default_model: c.default_model,
        });
        imported.push(created);
        // 同步更新本次快照，防止同一批次内重复条目被重复导入。
        existing.push(created);
      } catch (error) {
        skipped.push({ source_id: c.source_id, name: c.name, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    if (wanted) {
      for (const id of wanted) {
        if (!parsed.some((c) => c.source_id === id)) skipped.push({ source_id: id, name: id, reason: localized(loc("文件里已经没有这一条了（预览之后文件变过？）", "That entry is no longer in the file (did the file change after the preview?)")) });
      }
    }
    return { imported, skipped, notes: preview.notes };
  }

  listProviders(): ProviderView[] {
    const rows = this.store.db
      .prepare("SELECT * FROM providers ORDER BY official ASC, name ASC")
      .all() as unknown as ProviderRow[];
    return rows.map((row) => this.providerView(row));
  }

  getProvider(id: string): ProviderView {
    const row = this.providerRow(id);
    if (row === undefined) {
      throw new HttpError(ERROR_CODES.PROVIDER_NOT_FOUND, loc(`供应商不存在：${id}`, `Provider doesn't exist: ${id}`), null);
    }
    return this.providerView(row);
  }

  createProvider(body: CreateProviderBody): ProviderView {
    const baseUrl = checkUrl(body.base_url, "Base URL");
    if (body.protocol === "local" && baseUrl === null) {
      throw new HttpError(ERROR_CODES.PROVIDER_INVALID, loc("本地服务必须给 Base URL", "A local service needs a base URL"), loc("比如 http://127.0.0.1:11434/v1", "For example, http://127.0.0.1:11434/v1"));
    }
    this.checkHarnessScope(body.harness_scope);
    this.checkModels(body.models);
    const authType = body.auth_type ?? (body.protocol === "local" ? "none" : "api_key");
    if (authType === "none" && body.api_key !== undefined) {
      throw new HttpError(ERROR_CODES.PROVIDER_INVALID, loc("无认证的供应商不收 API Key", "A provider without authentication doesn't take an API key"), loc("要么改认证类型，要么别填 Key", "Change the authentication type, or don't fill in a key"));
    }
    // Key 先进凭据库：库锁着就当场失败，不留一个「建好了但没钥匙」的半成品。
    const proxySplit = splitProxyUrl(body.request_overrides?.proxy, localized(loc("代理", "The proxy")));
    if (body.request_overrides?.proxy_credential_ref != null) {
      throw new HttpError(
        ERROR_CODES.PROVIDER_INVALID,
        loc("不能直接指定 proxy_credential_ref", "Cannot assign proxy_credential_ref directly"),
        loc("请通过 proxy-credential 接口录入，或在 request_overrides.proxy 中由服务端自动剥离入库。", "Use the proxy-credential endpoint, or let the server strip userinfo from request_overrides.proxy into the vault."),
      );
    }
    const credential = body.api_key !== undefined ? this.credentials.create(body.api_key) : null;
    let proxyCredential: NonNullable<ProviderView["proxy_credential"]> | null = null;
    try {
      if (proxySplit.authSecret !== null) {
        proxyCredential = this.credentials.create(proxySplit.authSecret);
      }
    } catch (error) {
      if (credential !== null) this.credentials.destroy(credential.ref);
      throw error;
    }
    const id = `prov_${randomUUID()}`;
    const now = this.now();
    try {
      this.store.db
        .prepare(
          `INSERT INTO providers
             (id, name, protocol, base_url, auth_type, credential_ref, models_json, models_fetched_at,
              default_model, harness_scope_json, request_overrides_json, official, official_harness,
              created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 0, NULL, ?, ?)`,
        )
        .run(
          id,
          body.name,
          body.protocol,
          baseUrl,
          authType,
          credential?.ref ?? null,
          JSON.stringify(body.models ?? []),
          body.default_model ?? null,
          JSON.stringify(body.harness_scope ?? []),
          JSON.stringify({
            ...EMPTY_OVERRIDES,
            ...definedOnly(body.request_overrides),
            proxy: proxySplit.url,
            proxy_credential_ref: proxyCredential?.ref ?? null,
          }),
          now,
          now,
        );
    } catch (error) {
      if (credential !== null) this.credentials.destroy(credential.ref);
      if (proxyCredential !== null) this.credentials.destroy(proxyCredential.ref);
      throw error;
    }
    return this.getProvider(id);
  }

  /**
   * 改供应商。整笔变更要么全成要么回滚：先预检漂移（有漂移就停在门口），
   * 再写文件（失败自动还原），最后落数据库。数据库那步失败也把文件还原。
   */
  patchProvider(
    id: string,
    body: PatchProviderBody,
  ): { provider: ProviderView; impact: ChangeImpact; pending_instances: string[] } {
    const before = this.getProvider(id);
    if (before.official) {
      const allowed = new Set(["models", "models_fetched_at", "default_model", "name"]);
      const illegal = Object.keys(body).filter((key) => !allowed.has(key) && key !== "apply_managed_config");
      if (illegal.length > 0) {
        throw new HttpError(
          ERROR_CODES.PROVIDER_OFFICIAL_IMMUTABLE,
          loc("官方订阅不是自定义供应商", "An official subscription isn't a custom provider"),
          loc(`它的配置面是登录和模型目录，${illegal.join("、")} 不能改。要用 API Key 就新建一个供应商。`, `Its configuration surface is login and the model catalog, and ${illegal.join("、")} can't change. For an API key, create a new provider.`),
        );
      }
    }
    this.checkHarnessScope(body.harness_scope);
    this.checkModels(body.models);
    const proxyUpdate = this.prepareProxyOverrideUpdate(before.request_overrides, body.request_overrides);
    let snapshots: { path: string; content: string | null }[] = [];
    let instances: ExecutorInstanceView[] = [];
    const pending: string[] = [];
    try {
      const after: ProviderView = {
        ...before,
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.protocol !== undefined ? { protocol: body.protocol } : {}),
        ...(body.base_url !== undefined ? { base_url: checkUrl(body.base_url, "Base URL") } : {}),
        ...(body.auth_type !== undefined ? { auth_type: body.auth_type } : {}),
        ...(body.models !== undefined ? { models: body.models } : {}),
        ...(body.models_fetched_at !== undefined ? { models_fetched_at: body.models_fetched_at } : {}),
        ...(body.default_model !== undefined ? { default_model: body.default_model } : {}),
        ...(body.harness_scope !== undefined ? { harness_scope: body.harness_scope } : {}),
        request_overrides: proxyUpdate.overrides,
        updated_at: this.now(),
      };
      instances = this.instancesOfProvider(id);
      // 协议/范围改完还得让已有实例合法，不许改出悬空组合。
      for (const instance of instances) this.assertProviderFits(instance.harness, after);

      const apply = body.apply_managed_config ?? true;
      const plans: { instance: ExecutorInstanceView; writes: FileWrite[]; files: { relative_path: string; content: string }[] }[] = [];
      for (const instance of instances) {
        // 与 createInstance 一致：只有受管 home 才自动写入，external 默认只读，shared_with 归主人实例。
        if (instance.home.mode !== "managed") continue;
        const generated = generateNativeConfig(instance, after, this.currentConfigFiles(instance));
        if (generated.state !== "ready") continue;
        if (!apply) {
          pending.push(instance.id);
          continue;
        }
        const drift = this.driftOf(instance, generated.files.map((file) => file.relative_path));
        const drifted = drift.filter((file) => file.drift === "external_change" || file.drift === "missing");
        if (drifted.length > 0) {
          throw new HttpError(
            ERROR_CODES.CONFIG_DRIFT,
            loc(`实例「${instance.name}」的受管配置被外部改过，供应商变更停在门口`, `Instance “${instance.name}”'s managed configuration was changed externally, so the provider change stopped at the door`),
            loc("先去那个实例的受管配置里三选一（以外部为准/恢复受管/手动合并），或者这次变更关掉自动应用", "Settle the three-way choice in that instance's managed configuration first (external wins, restore managed, manual merge), or turn off automatic apply for this change"),
            { instance_id: instance.id, files: drifted.map((file) => file.relative_path) },
          );
        }
        plans.push({
          instance,
          writes: generated.files.map((file) => ({
            path: join(instance.home_path!, file.relative_path),
            content: file.content,
            restricted: true,
          })),
          files: generated.files,
        });
      }

      snapshots = plans.flatMap((plan) =>
        plan.writes.map((write) => ({
          path: write.path,
          content: existsSync(write.path) ? readFileSync(write.path, "utf8") : null,
        })),
      );
      writeFilesWithRollback(plans.flatMap((plan) => plan.writes), this.fault);
      this.fault?.("provider-db");
      this.store.transaction(() => {
        this.writeProviderRow(after);
        for (const plan of plans) this.recordApplied(plan.instance.id, plan.files, localized(loc(`供应商「${after.name}」变更`, `Provider “${after.name}” changed`)));
      });
    } catch (error) {
      proxyUpdate.rollback();
      for (const snapshot of snapshots) {
        try {
          if (snapshot.content === null) rmSync(snapshot.path, { force: true });
          else writeFileSync(snapshot.path, snapshot.content, { encoding: "utf8", mode: 0o600 });
        } catch {
          // 回滚尽力而为
        }
      }
      throw error instanceof HttpError
        ? error
        : new HttpError(ERROR_CODES.CONFIG_WRITE_FAILED, loc("供应商变更没写成，已经回滚", "The provider change didn't write and has been rolled back"), loc("配置和引用都保持变更前的样子", "Configuration and references stay exactly as they were before the change"));
    }
    proxyUpdate.commit();
    return {
      provider: this.getProvider(id),
      impact: this.impactOfInstances(instances.map((instance) => instance.id), [
        localized(loc("改动对下一轮生效；正在跑的轮次用的是开始时锁定的配置。", "The change takes effect next turn; a turn already running uses the configuration locked in when it started.")),
        ...(pending.length > 0 ? [localized(loc(`${pending.length} 个实例的受管配置还没应用这次变更。`, `${pending.length} instances haven't applied this change to their managed configuration yet.`))] : []),
      ]),
      pending_instances: pending,
    };
  }

  deleteProvider(id: string): { deleted: string } {
    const provider = this.getProvider(id);
    if (provider.official) {
      throw new HttpError(ERROR_CODES.PROVIDER_OFFICIAL_IMMUTABLE, loc("官方订阅删不掉", "An official subscription can't be deleted"), loc("不用它就不建它的实例", "If you don't use it, just don't create its instance"));
    }
    const instances = this.instancesOfProvider(id);
    if (instances.length > 0) {
      throw new HttpError(
        ERROR_CODES.PROVIDER_IN_USE,
        loc(`还有 ${instances.length} 个实例在用「${provider.name}」，不留悬空引用`, `${instances.length} instances still use “${provider.name}”, and dangling references aren't left behind`),
        loc("先把这些实例改到别的供应商或删掉，再删供应商", "Move those instances to another provider or delete them first, then delete the provider"),
        { instances: instances.map((instance) => ({ id: instance.id, name: instance.name, harness: instance.harness })) },
      );
    }
    this.store.db.prepare("DELETE FROM providers WHERE id = ?").run(id);
    if (provider.credential_ref !== null) this.credentials.destroy(provider.credential_ref);
    if (provider.request_overrides.proxy_credential_ref) this.credentials.destroy(provider.request_overrides.proxy_credential_ref);
    return { deleted: id };
  }

  providerImpact(id: string): ChangeImpact {
    this.getProvider(id);
    return this.impactOfInstances(
      this.instancesOfProvider(id).map((instance) => instance.id),
      [localized(loc("保存前预览：下面这些实例、会话、团队、使命和排队任务都会受这次变更影响，生效时机是下一轮。", "Preview before saving: the instances, sessions, teams, missions, and queued tasks below all feel this change, and it takes effect next turn."))],
    );
  }

  /** 供应商凭据的写入/替换/清除，带传播报告。 */
  putProviderCredential(id: string, secret: string): { credential: NonNullable<ProviderView["credential"]>; impact: ChangeImpact; running_turns_keep_old_secret: number } {
    const provider = this.getProvider(id);
    if (provider.official) {
      throw new HttpError(ERROR_CODES.PROVIDER_OFFICIAL_IMMUTABLE, loc("官方订阅不收 API Key", "An official subscription doesn't take an API key"), loc("订阅走官方登录", "Subscriptions go through the official login"));
    }
    const credential =
      provider.credential_ref === null
        ? this.credentials.create(secret)
        : this.credentials.replace(provider.credential_ref, secret);
    if (provider.credential_ref === null) {
      this.store.db.prepare("UPDATE providers SET credential_ref = ?, updated_at = ? WHERE id = ?").run(credential.ref, this.now(), id);
    }
    const impact = this.providerImpact(id);
    return { credential, impact, running_turns_keep_old_secret: impact.running_turns };
  }

  clearProviderCredential(id: string): { credential: NonNullable<ProviderView["credential"]>; impact: ChangeImpact; running_turns_keep_old_secret: number } {
    const provider = this.getProvider(id);
    if (provider.credential_ref === null) {
      throw new HttpError(ERROR_CODES.CREDENTIAL_NOT_SET, loc("这个供应商本来就没设 Key", "This provider never had a key set"), null);
    }
    const credential = this.credentials.clear(provider.credential_ref);
    const impact = this.providerImpact(id);
    return { credential, impact, running_turns_keep_old_secret: impact.running_turns };
  }

  /** 从外部文件/环境导入供应商凭据：明文不经过 HTTP。 */
  importProviderCredential(id: string, source: CredentialImportBody["source"]) {
    const { secret, warnings } = this.credentials.readExternalSecret(source);
    return { ...this.putProviderCredential(id, secret), warnings };
  }

  importInstanceCredential(id: string, source: CredentialImportBody["source"]) {
    const { secret, warnings } = this.credentials.readExternalSecret(source);
    return { ...this.putInstanceCredential(id, secret), warnings };
  }

  /**
   * 代理认证凭据（providers）：明文只进凭据库，绝不写进数据库/日志/diff。
   * 如果传入的是带认证的完整代理 URL，自动剥离出无认证 URL 更新 request_overrides.proxy。
   */
  putProviderProxyCredential(id: string, secret: string) {
    const provider = this.getProvider(id);
    if (provider.official) {
      throw new HttpError(ERROR_CODES.PROVIDER_OFFICIAL_IMMUTABLE, loc("官方订阅的代理凭据请挂在具体实例上", "Attach proxy credentials for an official subscription to its instance"), null);
    }
    const parsed = this.extractProxySecretInput(secret);
    const existingRef = provider.request_overrides.proxy_credential_ref ?? null;
    const credential = existingRef === null
      ? this.credentials.create(parsed.authSecret)
      : this.credentials.replace(existingRef, parsed.authSecret);
    const nextOverrides = {
      ...provider.request_overrides,
      ...(parsed.cleanUrl !== null ? { proxy: parsed.cleanUrl } : {}),
      proxy_credential_ref: credential.ref,
    };
    this.store.db.prepare("UPDATE providers SET request_overrides_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(nextOverrides), this.now(), id);
    const impact = this.providerImpact(id);
    return { proxy_credential: credential, proxy: nextOverrides.proxy, impact, running_turns_keep_old_secret: impact.running_turns };
  }

  clearProviderProxyCredential(id: string) {
    const provider = this.getProvider(id);
    const existingRef = provider.request_overrides.proxy_credential_ref ?? null;
    if (existingRef === null) {
      throw new HttpError(ERROR_CODES.CREDENTIAL_NOT_SET, loc("这个供应商没有设置代理认证凭据", "This provider has no proxy auth credential set"), null);
    }
    const credential = this.credentials.clear(existingRef);
    const impact = this.providerImpact(id);
    return { proxy_credential: credential, impact, running_turns_keep_old_secret: impact.running_turns };
  }

  importProviderProxyCredential(id: string, source: CredentialImportBody["source"]) {
    const { secret, warnings } = this.credentials.readExternalSecret(source);
    return { ...this.putProviderProxyCredential(id, secret), warnings };
  }

  /**
   * 代理认证凭据（instances）：适用于官方订阅（如 agy）或实例级覆盖。
   * 传入完整代理 URL（如从环境变量 HTTPS_PROXY 导入）时自动剥离明文凭据入库。
   */
  putInstanceProxyCredential(id: string, secret: string) {
    const instance = this.getInstance(id);
    const parsed = this.extractProxySecretInput(secret);
    const existingRef = instance.request_overrides.proxy_credential_ref ?? null;
    const credential = existingRef === null
      ? this.credentials.create(parsed.authSecret)
      : this.credentials.replace(existingRef, parsed.authSecret);
    const nextOverrides = {
      ...instance.request_overrides,
      ...(parsed.cleanUrl !== null ? { proxy: parsed.cleanUrl } : {}),
      proxy_credential_ref: credential.ref,
    };
    this.store.db.prepare("UPDATE executor_instances SET request_overrides_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(nextOverrides), this.now(), id);
    const impact = this.impactOfInstances([id], [localized(loc("新代理凭据下一轮生效，仅注入此实例的子进程 env。", "The new proxy credential takes effect next turn, injected only into this instance's child env."))]);
    return { proxy_credential: credential, proxy: nextOverrides.proxy, impact, running_turns_keep_old_secret: impact.running_turns };
  }

  clearInstanceProxyCredential(id: string) {
    const instance = this.getInstance(id);
    const existingRef = instance.request_overrides.proxy_credential_ref ?? null;
    if (existingRef === null) {
      throw new HttpError(ERROR_CODES.CREDENTIAL_NOT_SET, loc("这个实例没有设置代理认证凭据", "This instance has no proxy auth credential set"), null);
    }
    const credential = this.credentials.clear(existingRef);
    const impact = this.impactOfInstances([id], [localized(loc("代理认证凭据已清除，下一轮不注入认证信息。", "The proxy auth credential is cleared; next turn won't inject proxy auth."))]);
    return { proxy_credential: credential, impact, running_turns_keep_old_secret: impact.running_turns };
  }

  importInstanceProxyCredential(id: string, source: CredentialImportBody["source"]) {
    const { secret, warnings } = this.credentials.readExternalSecret(source);
    return { ...this.putInstanceProxyCredential(id, secret), warnings };
  }

  private extractProxySecretInput(secret: string): { cleanUrl: string | null; authSecret: string } {
    const trimmed = secret.trim();
    if (/^https?:\/\//i.test(trimmed)) {
      const split = splitProxyUrl(trimmed, localized(loc("代理", "The proxy")));
      if (split.authSecret === null) {
        throw new HttpError(
          ERROR_CODES.PROVIDER_INVALID,
          loc("这个代理 URL 不含用户名或密码", "This proxy URL carries no username or password"),
          loc("免认证代理直接填 request_overrides.proxy 即可，不用进凭据库。", "An unauthenticated proxy goes straight into request_overrides.proxy without the vault."),
        );
      }
      return { cleanUrl: split.url, authSecret: split.authSecret };
    }
    return { cleanUrl: null, authSecret: trimmed };
  }

  private prepareProxyOverrideUpdate(
    before: ProviderView["request_overrides"],
    patch: PatchProviderBody["request_overrides"],
  ): { overrides: ProviderView["request_overrides"]; commit: () => void; rollback: () => void } {
    const existingRef = before.proxy_credential_ref ?? null;
    if (patch?.proxy_credential_ref != null && patch.proxy_credential_ref !== existingRef) {
      throw new HttpError(
        ERROR_CODES.PROVIDER_INVALID,
        loc("不能直接指定 proxy_credential_ref", "Cannot assign proxy_credential_ref directly"),
        loc("请通过 proxy-credential 接口录入，或在 request_overrides.proxy 中由服务端自动剥离入库。", "Use the proxy-credential endpoint, or let the server strip userinfo from request_overrides.proxy into the vault."),
      );
    }
    const merged: ProviderView["request_overrides"] = {
      ...before,
      ...definedOnly(patch),
      proxy_credential_ref: existingRef,
    };
    if (patch?.proxy_credential_ref === null) {
      merged.proxy_credential_ref = null;
    }
    let createdRef: string | null = null;
    let oldSecretToRestore: { ref: string; secret: string | null } | null = null;
    let refsToDestroyOnCommit: string[] = [];

    if (patch?.proxy !== undefined) {
      const split = splitProxyUrl(patch.proxy, localized(loc("代理", "The proxy")));
      merged.proxy = split.url;
      if (split.url === null) {
        if (existingRef !== null) refsToDestroyOnCommit.push(existingRef);
        merged.proxy_credential_ref = null;
      } else if (split.authSecret !== null) {
        if (existingRef === null || patch?.proxy_credential_ref === null) {
          const cred = this.credentials.create(split.authSecret);
          createdRef = cred.ref;
          merged.proxy_credential_ref = cred.ref;
          if (existingRef !== null) refsToDestroyOnCommit.push(existingRef);
        } else {
          oldSecretToRestore = { ref: existingRef, secret: this.credentials.resolve(existingRef) };
          this.credentials.replace(existingRef, split.authSecret);
          merged.proxy_credential_ref = existingRef;
        }
      } else if (existingRef !== null && !sameOrigin(before.proxy, split.url)) {
        // 换了代理主机却没带新凭据：绝不把旧代理密码发给新代理主机。
        refsToDestroyOnCommit.push(existingRef);
        merged.proxy_credential_ref = null;
      }
    } else if (patch?.proxy_credential_ref === null && existingRef !== null) {
      refsToDestroyOnCommit.push(existingRef);
      merged.proxy_credential_ref = null;
    }

    return {
      overrides: merged,
      commit: () => {
        for (const ref of refsToDestroyOnCommit) this.credentials.destroy(ref);
      },
      rollback: () => {
        if (createdRef !== null) this.credentials.destroy(createdRef);
        if (oldSecretToRestore !== null) {
          if (oldSecretToRestore.secret === null) this.credentials.clear(oldSecretToRestore.ref);
          else this.credentials.replace(oldSecretToRestore.ref, oldSecretToRestore.secret);
        }
      },
    };
  }

  private providerRow(id: string): ProviderRow | undefined {
    return this.store.db.prepare("SELECT * FROM providers WHERE id = ?").get(id) as ProviderRow | undefined;
  }

  private writeProviderRow(view: ProviderView): void {
    this.store.db
      .prepare(
        `UPDATE providers SET name = ?, protocol = ?, base_url = ?, auth_type = ?, models_json = ?,
           models_fetched_at = ?, default_model = ?, harness_scope_json = ?, request_overrides_json = ?,
           updated_at = ? WHERE id = ?`,
      )
      .run(
        view.name,
        view.protocol,
        view.base_url,
        view.auth_type,
        JSON.stringify(view.models),
        view.models_fetched_at,
        view.default_model,
        JSON.stringify(view.harness_scope),
        JSON.stringify(view.request_overrides),
        view.updated_at,
        view.id,
      );
  }

  /**
   * 显式拉取模型目录。只在用户点的时候发请求，绝不暗中探；
   * 钥匙只进请求头，错误信息里没有钥匙也没有响应原文（上游可能回显）。
   * 拉不到不挡手填——目录本来就能手填。
   */
  async fetchProviderModels(id: string): Promise<{ provider: ProviderView; fetched: number; note: string }> {
    const provider = this.getProvider(id);
    if (provider.official || provider.base_url === null) {
      throw new HttpError(ERROR_CODES.PROVIDER_INVALID, loc("官方订阅和没填 Base URL 的供应商没有可拉的目录", "Official subscriptions and providers without a base URL have no catalog to fetch"), loc("模型目录手填就行", "Entering the model catalog by hand works fine"));
    }
    const url = `${provider.base_url.replace(/\/+$/, "")}/models`;
    const headers: Record<string, string> = { accept: "application/json" };
    if (provider.credential_ref !== null && provider.credential?.set === true) {
      const secret = this.credentials.resolve(provider.credential_ref);
      if (secret === null) throw new HttpError(ERROR_CODES.CREDENTIAL_NOT_SET, loc("凭据引用在，但钥匙不在库里", "The credential reference is there, but the key isn't in the vault"), loc("重新录入一次", "Record it once more"));
      if (provider.protocol === "anthropic_compat") {
        headers["x-api-key"] = secret;
        headers["anthropic-version"] = "2023-06-01";
      } else {
        headers["authorization"] = `Bearer ${secret}`;
      }
    }
    let response: Response;
    try {
      response = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
    } catch {
      throw new HttpError(ERROR_CODES.PROVIDER_INVALID, loc(`连不上 ${url}`, `Can't reach ${url}`), loc("检查 Base URL 和代理；目录也可以手填", "Check the base URL and proxy; the catalog can also be entered by hand"));
    }
    if (!response.ok) {
      throw new HttpError(
        ERROR_CODES.PROVIDER_INVALID,
        loc(`拉目录被上游拒了（HTTP ${response.status}）`, `Upstream refused the catalog fetch (HTTP ${response.status})`),
        response.status === 401 || response.status === 403 ? loc("多半是 Key 不对。目录也可以手填。", "Most likely the key is wrong. The catalog can also be entered by hand.") : loc("目录也可以手填", "The catalog can also be entered by hand"),
      );
    }
    const body = (await response.json().catch(() => null)) as { data?: { id?: unknown; display_name?: unknown }[] } | null;
    const items = Array.isArray(body?.data) ? body.data : [];
    const known = new Map(provider.models.map((m) => [m.id, m]));
    const fetched = items
      .filter((item): item is { id: string; display_name?: unknown } => typeof item.id === "string" && item.id !== "")
      .map((item) => {
        const existing = known.get(item.id);
        // 手填过的条目保留用户填的上下文/多模态，只把来源升级成「目录里有」。
        if (existing !== undefined) return { ...existing, source: "provider_models" as const };
        return {
          id: item.id,
          label: typeof item.display_name === "string" ? item.display_name : item.id,
          // A5 修：以前写的是 "fetched"，契约枚举里根本没这个值，前端一按
          // schema 校验供应商响应就会整页炸。服务端自己不校验出站，所以一直没暴露。
          source: "provider_models" as const,
          // 上游 /models 一般不给上下文和多模态，别编。
          context_tokens: null, max_output_tokens: null, multimodal: null, efforts: [],
        };
      });
    // 上游没回的手填条目不删：中转的 /models 常常不全，用户手填就是因为目录不全。
    const fetchedIds = new Set(fetched.map((m) => m.id));
    const models = [...fetched, ...provider.models.filter((m) => m.source === "user_entered" && !fetchedIds.has(m.id))];
    if (models.length === 0) {
      throw new HttpError(ERROR_CODES.PROVIDER_INVALID, loc("上游回了，但目录里没有能认的模型", "Upstream answered, but the catalog holds no recognizable models"), loc("手填吧", "Enter them by hand"));
    }
    this.store.db.prepare("UPDATE providers SET models_json = ?, models_fetched_at = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(models), this.now(), this.now(), id);
    return { provider: this.getProvider(id), fetched: fetched.length, note: localized(loc("上下文和多模态上游没给的留了空；手填条目没被覆盖，上游没回的手填模型也保留了。", "Context and multimodality stay empty where the upstream didn't provide them. Hand-entered entries weren't overwritten, and hand-entered models the upstream didn't return stayed too.")) };
  }

  private providerView(row: ProviderRow): ProviderView {
    const count = this.store.db
      .prepare("SELECT COUNT(*) AS n FROM executor_instances WHERE provider_id = ?")
      .get(row.id) as { n: number };
    // 官方订阅行不可改，名字是种子文案不是用户数据，出门时按语言给。
    // 用户自己建的供应商名原样过，翻译它等于改用户的东西。
    const officialSeed = row.official === 1
      ? OFFICIAL_SUBSCRIPTIONS.find((seed) => seed.harness === row.official_harness && seed.name["zh-CN"] === row.name)
      : undefined;
    const parsedOverrides = { ...EMPTY_OVERRIDES, ...parseJson(row.request_overrides_json, {}) };
    return {
      id: row.id,
      name: officialSeed ? localized(officialSeed.name) : row.name,
      protocol: row.protocol as ProviderView["protocol"],
      base_url: row.base_url,
      auth_type: row.auth_type as ProviderView["auth_type"],
      credential_ref: row.credential_ref,
      credential: this.credentials.status(row.credential_ref),
      proxy_credential: this.credentials.status(parsedOverrides.proxy_credential_ref ?? null),
      // 存量行里可能有 A5 之前写的 source:"fetched"（非法枚举），读的时候归一。
      models: (parseJson(row.models_json, []) as { source?: string }[]).map((m) =>
        m.source === "fetched" ? { ...m, source: "provider_models" } : m,
      ) as never,
      models_fetched_at: row.models_fetched_at,
      default_model: row.default_model,
      harness_scope: parseJson(row.harness_scope_json, []),
      request_overrides: parsedOverrides,
      official: row.official === 1,
      official_harness: row.official_harness,
      instance_count: count.n,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  private checkHarnessScope(scope: string[] | undefined): void {
    for (const harness of scope ?? []) {
      if (HARNESS_PROVIDER_SUPPORT[harness] === undefined) {
        throw new HttpError(ERROR_CODES.PROVIDER_INVALID, loc(`不认识的执行器：${harness}`, `Unrecognized executor: ${harness}`), null);
      }
    }
  }

  private checkModels(models: ProviderView["models"] | undefined): void {
    const seen = new Set<string>();
    for (const model of models ?? []) {
      if (seen.has(model.id)) {
        throw new HttpError(ERROR_CODES.PROVIDER_INVALID, loc(`模型目录里 ${model.id} 重复`, `${model.id} appears twice in the model catalog`), null);
      }
      seen.add(model.id);
    }
  }

  /** 这家的实例能不能挂这个供应商。证据不足的组合在这里就拒，不等运行。 */
  assertProviderFits(harness: string, provider: ProviderView): void {
    const support = HARNESS_PROVIDER_SUPPORT[harness];
    if (support === undefined) {
      throw new HttpError(ERROR_CODES.PROVIDER_INVALID, loc(`不认识的执行器：${harness}`, `Unrecognized executor: ${harness}`), null);
    }
    if (provider.official) {
      if (provider.official_harness !== harness) {
        throw new HttpError(
          ERROR_CODES.PROVIDER_UNSUPPORTED_FOR_HARNESS,
          loc(`「${provider.name}」是 ${provider.official_harness} 的官方订阅，挂不到 ${harness} 上`, `“${provider.name}” is ${provider.official_harness}'s official subscription and can't attach to ${harness}`),
          null,
        );
      }
      return;
    }
    if (provider.harness_scope.length > 0 && !provider.harness_scope.includes(harness)) {
      throw new HttpError(
        ERROR_CODES.PROVIDER_UNSUPPORTED_FOR_HARNESS,
        loc(`供应商「${provider.name}」的适用范围里没有 ${harness}`, `Provider “${provider.name}” doesn't apply to ${harness}`),
        loc("改供应商的适用范围，或者选别的供应商", "Change the provider's scope, or pick another provider"),
      );
    }
    const protocol = provider.protocol === "local" ? "openai_compat" : provider.protocol;
    if (!support.protocols.includes(protocol as (typeof support.protocols)[number])) {
      throw new HttpError(
        ERROR_CODES.PROVIDER_UNSUPPORTED_FOR_HARNESS,
        loc(`${harness} 不支持 ${provider.protocol} 供应商`, `${harness} doesn't support ${provider.protocol} providers`),
        support.custom_base_url.note,
      );
    }
  }

  /* ---------------------------------------------------------------- 实例 */

  listInstances(): ExecutorInstanceView[] {
    const rows = this.store.db
      .prepare("SELECT * FROM executor_instances ORDER BY harness ASC, name ASC")
      .all() as unknown as InstanceRow[];
    return rows.map((row) => this.instanceView(row));
  }

  getInstance(id: string): ExecutorInstanceView {
    const row = this.instanceRow(id);
    if (row === undefined) throw new HttpError(ERROR_CODES.INSTANCE_NOT_FOUND, loc(`实例不存在：${id}`, `Instance doesn't exist: ${id}`), null);
    return this.instanceView(row);
  }

  instancesOfProvider(providerId: string): ExecutorInstanceView[] {
    const rows = this.store.db
      .prepare("SELECT * FROM executor_instances WHERE provider_id = ? ORDER BY name ASC")
      .all(providerId) as unknown as InstanceRow[];
    return rows.map((row) => this.instanceView(row));
  }

  createInstance(body: CreateInstanceBody): ExecutorInstanceView {
    const provider = this.getProvider(body.provider_id);
    this.assertProviderFits(body.harness, provider);
    this.checkInstanceRefs(body.harness, body.quota_pool_id, body.subscription_account_id);
    this.checkHome(body.home, body.harness);
    const declared = checkDeclaredEnv(body.declared_env);
    const proxySplit = splitProxyUrl(body.request_overrides?.proxy, localized(loc("代理", "The proxy")));
    if (body.request_overrides?.proxy_credential_ref != null) {
      throw new HttpError(
        ERROR_CODES.PROVIDER_INVALID,
        loc("不能直接指定 proxy_credential_ref", "Cannot assign proxy_credential_ref directly"),
        loc("请通过 proxy-credential 接口录入，或在 request_overrides.proxy 中由服务端自动剥离入库。", "Use the proxy-credential endpoint, or let the server strip userinfo from request_overrides.proxy into the vault."),
      );
    }
    const credential = body.api_key !== undefined ? this.credentials.create(body.api_key) : null;
    let proxyCredential: NonNullable<ExecutorInstanceView["proxy_credential"]> | null = null;
    try {
      if (proxySplit.authSecret !== null) proxyCredential = this.credentials.create(proxySplit.authSecret);
    } catch (error) {
      if (credential !== null) this.credentials.destroy(credential.ref);
      throw error;
    }
    const id = `inst_${randomUUID()}`;
    const now = this.now();
    try {
      this.store.db
        .prepare(
          `INSERT INTO executor_instances
             (id, name, harness, slot, provider_id, credential_ref, profile, defaults_json, quota_pool_id,
              subscription_account_id, enabled, home_json, declared_env_json, request_overrides_json,
              origin, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'user', ?, ?)`,
        )
        .run(
          id,
          body.name,
          body.harness,
          body.slot ?? null,
          body.provider_id,
          credential?.ref ?? null,
          body.profile ?? null,
          JSON.stringify({
            model: body.defaults?.model ?? null,
            effort: body.defaults?.effort ?? null,
            permission_preset: body.defaults?.permission_preset ?? null,
          }),
          body.quota_pool_id ?? null,
          body.subscription_account_id ?? null,
          body.enabled === false ? 0 : 1,
          JSON.stringify(body.home ?? { mode: "managed" }),
          JSON.stringify(declared),
          JSON.stringify({
            ...EMPTY_OVERRIDES,
            ...definedOnly(body.request_overrides),
            proxy: proxySplit.url,
            proxy_credential_ref: proxyCredential?.ref ?? null,
          }),
          now,
          now,
        );
    } catch (error) {
      if (credential !== null) this.credentials.destroy(credential.ref);
      if (proxyCredential !== null) this.credentials.destroy(proxyCredential.ref);
      throw error;
    }
    const instance = this.getInstance(id);
    if (instance.home_path !== null) mkdirSync(instance.home_path, { recursive: true, mode: 0o700 });
    // 受管 home 建完就落配置。外部目录默认只读：不自动写用户的原生目录，
    // 显式预览/应用（三选一）才动。共享 home 由主人实例管，客人绝不覆盖。
    if (instance.home.mode === "managed") this.applyManagedConfig(id, { reason: localized(loc("实例创建", "Instance created")), actor: "system" });
    return this.getInstance(id);
  }

  patchInstance(
    id: string,
    body: PatchInstanceBody,
  ): { instance: ExecutorInstanceView; impact: ChangeImpact } {
    const before = this.getInstance(id);
    const provider = this.getProvider(body.provider_id ?? before.provider_id);
    this.assertProviderFits(before.harness, provider);
    this.checkInstanceRefs(
      before.harness,
      body.quota_pool_id === undefined ? before.quota_pool_id : body.quota_pool_id,
      body.subscription_account_id === undefined
        ? before.subscription_account_id
        : body.subscription_account_id,
    );
    if (body.home !== undefined) this.checkHome(body.home, before.harness, id);
    const declared = body.declared_env !== undefined ? checkDeclaredEnv(body.declared_env) : before.declared_env;
    const proxyUpdate = this.prepareProxyOverrideUpdate(before.request_overrides, body.request_overrides);
    let snapshots: { path: string; content: string | null }[] = [];
    try {
      const after: ExecutorInstanceView = {
        ...before,
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.slot !== undefined ? { slot: body.slot } : {}),
        provider_id: provider.id,
        ...(body.profile !== undefined ? { profile: body.profile } : {}),
        defaults: { ...before.defaults, ...definedOnly(body.defaults) },
        ...(body.quota_pool_id !== undefined ? { quota_pool_id: body.quota_pool_id } : {}),
        ...(body.subscription_account_id !== undefined
          ? { subscription_account_id: body.subscription_account_id }
          : {}),
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
        ...(body.home !== undefined ? { home: body.home } : {}),
        declared_env: declared,
        request_overrides: proxyUpdate.overrides,
        updated_at: this.now(),
      };
      after.home_path = this.resolveHomePath(after.id, after.harness, after.home);

      // 和供应商变更同一套原子性：漂移停门口、文件失败回滚、最后落库。
      // 与 createInstance 一致：只有受管 home 才自动写入，external 默认只读。
      const apply = body.apply_managed_config ?? true;
      const generated = apply && after.home.mode === "managed" && after.home_path !== null
        ? generateNativeConfig(after, provider, this.currentConfigFiles(after))
        : null;
      let writes: FileWrite[] = [];
      if (generated !== null && generated.state === "ready" && after.home_path !== null) {
        const drifted = this.driftOf(after, generated.files.map((f) => f.relative_path)).filter(
          (file) => file.drift === "external_change" || file.drift === "missing",
        );
        if (drifted.length > 0) {
          throw new HttpError(
            ERROR_CODES.CONFIG_DRIFT,
            loc(`实例「${after.name}」的受管配置被外部改过`, `Instance “${after.name}”'s managed configuration was changed externally`),
            loc("先三选一处理漂移，或者这次变更关掉自动应用", "Settle the drift with the three-way choice first, or turn off automatic apply for this change"),
            { instance_id: id, files: drifted.map((file) => file.relative_path) },
          );
        }
        writes = generated.files.map((file) => ({
          path: join(after.home_path!, file.relative_path),
          content: file.content,
          restricted: true,
        }));
      }
      snapshots = writes.map((write) => ({
        path: write.path,
        content: existsSync(write.path) ? readFileSync(write.path, "utf8") : null,
      }));
      writeFilesWithRollback(writes, this.fault);
      this.fault?.("instance-db");
      this.store.transaction(() => {
        this.writeInstanceRow(after);
        if (writes.length > 0 && generated !== null && generated.state === "ready") {
          this.recordApplied(id, generated.files, localized(loc("实例变更", "Instance changed")));
        }
      });
    } catch (error) {
      proxyUpdate.rollback();
      for (const snapshot of snapshots) {
        try {
          if (snapshot.content === null) rmSync(snapshot.path, { force: true });
          else writeFileSync(snapshot.path, snapshot.content, { encoding: "utf8", mode: 0o600 });
        } catch {
          // 尽力而为
        }
      }
      throw error instanceof HttpError
        ? error
        : new HttpError(ERROR_CODES.CONFIG_WRITE_FAILED, loc("实例变更没写成，已经回滚", "The instance change didn't write and has been rolled back"), null);
    }
    proxyUpdate.commit();
    return {
      instance: this.getInstance(id),
      impact: this.impactOfInstances([id], [
        body.provider_id !== undefined && body.provider_id !== before.provider_id
          ? localized(loc("换了供应商：已有原生会话下一轮会去新上游续聊，上下文缓存别指望还在；想干净就开新会话。", "The provider changed: existing native sessions will resume against the new upstream next turn, so don't count on context caches surviving. Start a new session if you want it clean."))
          : localized(loc("改动对下一轮生效。", "The change takes effect next turn.")),
      ]),
    };
  }

  cloneInstance(id: string, name: string, providerId?: string): ExecutorInstanceView {
    const source = this.getInstance(id);
    // 克隆是新 ID、新受管 home、不带凭据覆盖：原实例和它的账本不受影响，
    // 共享 home 必须用户自己再显式选，克隆不悄悄继承。
    return this.createInstance({
      name,
      harness: source.harness,
      slot: source.slot,
      provider_id: providerId ?? source.provider_id,
      profile: source.profile,
      defaults: source.defaults,
      quota_pool_id: source.quota_pool_id,
      subscription_account_id: source.subscription_account_id,
      enabled: source.enabled,
      home: { mode: "managed" },
      declared_env: source.declared_env,
      request_overrides: {
        timeout_ms: source.request_overrides.timeout_ms,
        retries: source.request_overrides.retries,
        proxy: source.request_overrides.proxy,
      },
    });
  }

  deleteInstance(id: string): { deleted: string; home_retained: string | null } {
    const instance = this.getInstance(id);
    const sessions = this.store.db
      .prepare(
        `SELECT s.id, s.title FROM session_instance_bindings b JOIN sessions s ON s.id = b.session_id
          WHERE b.instance_id = ?`,
      )
      .all(id) as unknown as { id: string; title: string }[];
    if (sessions.length > 0) {
      throw new HttpError(
        ERROR_CODES.INSTANCE_IN_USE,
        loc(`还有 ${sessions.length} 个会话绑着「${instance.name}」`, `${sessions.length} sessions are still bound to “${instance.name}”`),
        loc("先解绑或删掉这些会话。实例删了会话历史还在，但它就不知道该用谁跑下一轮了", "Unbind or delete those sessions first. Deleting the instance keeps session history, but the session would no longer know who should run its next turn"),
        { sessions },
      );
    }
    const shared = this.listInstances().filter(
      (other) => other.home.mode === "shared_with" && other.home.instance_id === id,
    );
    if (shared.length > 0) {
      throw new HttpError(
        ERROR_CODES.INSTANCE_IN_USE,
        loc(`${shared.length} 个实例在共享它的 home`, `${shared.length} instances share its home`),
        loc("先给它们换 home", "Give them another home first"),
        { instances: shared.map((other) => other.id) },
      );
    }
    this.store.transaction(() => {
      this.store.db.prepare("DELETE FROM executor_instances WHERE id = ?").run(id);
      this.store.db.prepare("DELETE FROM managed_config_files WHERE instance_id = ?").run(id);
      this.store.db.prepare("DELETE FROM managed_config_versions WHERE instance_id = ?").run(id);
      // A5 的两张表由设置服务建，裸建服务的单测里可能不在。成员绑定留着
      // 指向不存在的实例，成员页会显示一个选不回去的值。
      const has = (name: string) => this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;
      if (has("member_instance_bindings")) this.store.db.prepare("DELETE FROM member_instance_bindings WHERE instance_id = ?").run(id);
    });
    if (instance.credential_ref !== null) this.credentials.destroy(instance.credential_ref);
    if (instance.request_overrides.proxy_credential_ref) this.credentials.destroy(instance.request_overrides.proxy_credential_ref);
    // home 不删：里面有原生会话和登录态，删实例不等于删数据。
    return { deleted: id, home_retained: instance.home_path };
  }

  putInstanceCredential(id: string, secret: string) {
    const instance = this.getInstance(id);
    const credential =
      instance.credential_ref === null
        ? this.credentials.create(secret)
        : this.credentials.replace(instance.credential_ref, secret);
    if (instance.credential_ref === null) {
      this.store.db
        .prepare("UPDATE executor_instances SET credential_ref = ?, updated_at = ? WHERE id = ?")
        .run(credential.ref, this.now(), id);
    }
    const impact = this.impactOfInstances([id], [localized(loc("新钥匙下一轮生效。", "The new key takes effect next turn."))]);
    return { credential, impact, running_turns_keep_old_secret: impact.running_turns };
  }

  clearInstanceCredential(id: string) {
    const instance = this.getInstance(id);
    if (instance.credential_ref === null) {
      throw new HttpError(ERROR_CODES.CREDENTIAL_NOT_SET, loc("这个实例没有自己的 Key，它用的是供应商那把", "This instance has no key of its own; it uses the provider's"), null);
    }
    const credential = this.credentials.clear(instance.credential_ref);
    const impact = this.impactOfInstances([id], [localized(loc("清除后这个实例下一轮会因为没钥匙被拒，不会悄悄退回供应商那把。", "Once cleared, this instance gets refused next turn for having no key; it won't quietly fall back to the provider's."))]);
    return { credential, impact, running_turns_keep_old_secret: impact.running_turns };
  }

  private instanceRow(id: string): InstanceRow | undefined {
    return this.store.db.prepare("SELECT * FROM executor_instances WHERE id = ?").get(id) as
      | InstanceRow
      | undefined;
  }

  private writeInstanceRow(view: ExecutorInstanceView): void {
    this.store.db
      .prepare(
        `UPDATE executor_instances SET name = ?, slot = ?, provider_id = ?, profile = ?, defaults_json = ?,
           quota_pool_id = ?, subscription_account_id = ?, enabled = ?, home_json = ?, declared_env_json = ?,
           request_overrides_json = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        view.name,
        view.slot,
        view.provider_id,
        view.profile,
        JSON.stringify(view.defaults),
        view.quota_pool_id,
        view.subscription_account_id,
        view.enabled ? 1 : 0,
        JSON.stringify(view.home),
        JSON.stringify(view.declared_env),
        JSON.stringify(view.request_overrides),
        view.updated_at,
        view.id,
      );
  }

  private instanceView(row: InstanceRow): ExecutorInstanceView {
    const home = parseJson<InstanceHome>(row.home_json, { mode: "managed" });
    const parsedOverrides = { ...EMPTY_OVERRIDES, ...parseJson(row.request_overrides_json, {}) };
    return {
      id: row.id,
      name: row.name,
      harness: row.harness,
      slot: row.slot,
      provider_id: row.provider_id,
      credential_ref: row.credential_ref,
      credential: this.credentials.status(row.credential_ref),
      proxy_credential: this.credentials.status(parsedOverrides.proxy_credential_ref ?? null),
      profile: row.profile,
      defaults: { model: null, effort: null, permission_preset: null, ...parseJson(row.defaults_json, {}) },
      quota_pool_id: row.quota_pool_id,
      subscription_account_id: row.subscription_account_id,
      enabled: row.enabled === 1,
      home,
      home_path: this.resolveHomePath(row.id, row.harness, home),
      declared_env: parseJson(row.declared_env_json, {}),
      request_overrides: parsedOverrides,
      origin: row.origin as ExecutorInstanceView["origin"],
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  /**
   * 实例 home 解析。dsh 的 home 由槽位决定，回 null。
   *
   * Hermes 和 agy 第六阶段都有真结论了，所以不再回 null：
   * Hermes 的配置/会话能隔离，Python 依赖绑在安装 home，
   * 适配器启动前把 tools/installs 软链过去（共享的那半在界面明说）；
   * agy 在 Linux 上认 HOME，配置真落进受管目录，代价是子进程
   * 看不见你原来的 HOME（git 配置之类），这点也明说。
   */
  resolveHomePath(id: string, harness: string, home: InstanceHome, depth = 0): string | null {
    if (harness === "dsh") return null;
    if (home.mode === "external") return home.path;
    if (home.mode === "shared_with") {
      if (depth > 5) return null;
      const target = this.instanceRow(home.instance_id);
      if (target === undefined) return null;
      return this.resolveHomePath(target.id, target.harness, parseJson(target.home_json, { mode: "managed" }), depth + 1);
    }
    return join(this.dataDir, "instances", id, "home");
  }

  private checkHome(home: InstanceHome | undefined, harness: string, selfId?: string): void {
    if (home === undefined) return;
    if (home.mode === "external" && !isAbsolute(home.path)) {
      throw new HttpError(ERROR_CODES.PROVIDER_INVALID, loc("外部原生目录要给绝对路径", "An external native directory needs an absolute path"), null);
    }
    if (home.mode === "shared_with") {
      if (home.instance_id === selfId) {
        throw new HttpError(ERROR_CODES.PROVIDER_INVALID, loc("实例不能共享自己的 home", "An instance can't share its own home"), null);
      }
      const target = this.getInstance(home.instance_id);
      if (target.harness !== harness) {
        throw new HttpError(ERROR_CODES.PROVIDER_INVALID, loc("只能共享同一家执行器的 home", "Only instances of the same executor can share a home"), null);
      }
      // 沿着 shared_with 链检测环（如 A -> B -> A），避免 home_path 静默退化为 null。
      const visited = new Set<string>(selfId !== undefined ? [selfId] : []);
      let cursor: InstanceHome = target.home;
      let cursorId = target.id;
      while (cursor.mode === "shared_with") {
        if (visited.has(cursorId)) {
          throw new HttpError(ERROR_CODES.PROVIDER_INVALID, loc("shared_with 不能形成循环引用", "shared_with can't form a cycle"), null);
        }
        visited.add(cursorId);
        const nextRow = this.instanceRow(cursor.instance_id);
        if (nextRow === undefined) break;
        if (visited.has(nextRow.id)) {
          throw new HttpError(ERROR_CODES.PROVIDER_INVALID, loc("shared_with 不能形成循环引用", "shared_with can't form a cycle"), null);
        }
        cursorId = nextRow.id;
        cursor = parseJson<InstanceHome>(nextRow.home_json, { mode: "managed" });
      }
    }
  }

  private checkInstanceRefs(
    harness: string,
    quotaPoolId: string | null | undefined,
    accountId: string | null | undefined,
  ): void {
    if (quotaPoolId !== null && quotaPoolId !== undefined) this.getQuotaPool(quotaPoolId);
    if (accountId !== null && accountId !== undefined) {
      const account = this.getSubscriptionAccount(accountId);
      if (account.harness !== harness) {
        throw new HttpError(ERROR_CODES.PROVIDER_INVALID, loc(`订阅账号是 ${account.harness} 的，挂不到 ${harness} 实例上`, `The subscription account belongs to ${account.harness} and can't attach to a ${harness} instance`), null);
      }
    }
  }

  /* ---------------------------------------------------- 订阅账号与额度池 */

  createQuotaPool(name: string, note: string | null): QuotaPoolView {
    const id = `pool_${randomUUID()}`;
    const now = this.now();
    this.store.db
      .prepare("INSERT INTO quota_pools (id, name, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run(id, name, note, now, now);
    return this.getQuotaPool(id);
  }

  listQuotaPools(): QuotaPoolView[] {
    const rows = this.store.db.prepare("SELECT id FROM quota_pools ORDER BY name ASC").all() as unknown as { id: string }[];
    return rows.map((row) => this.getQuotaPool(row.id));
  }

  getQuotaPool(id: string): QuotaPoolView {
    const row = this.store.db.prepare("SELECT * FROM quota_pools WHERE id = ?").get(id) as
      | { id: string; name: string; note: string | null; created_at: string; updated_at: string }
      | undefined;
    if (row === undefined) throw new HttpError(ERROR_CODES.PROVIDER_NOT_FOUND, loc(`额度池不存在：${id}`, `Quota pool doesn't exist: ${id}`), null);
    const accounts = this.store.db
      .prepare("SELECT id FROM subscription_accounts WHERE quota_pool_id = ?")
      .all(id) as unknown as { id: string }[];
    return {
      ...row,
      account_ids: accounts.map((account) => account.id),
      instance_ids: this.poolInstanceIds(id, accounts.map((a) => a.id)),
    };
  }

  deleteQuotaPool(id: string): { deleted: string } {
    this.getQuotaPool(id);
    this.store.transaction(() => {
      this.store.db.prepare("UPDATE executor_instances SET quota_pool_id = NULL WHERE quota_pool_id = ?").run(id);
      this.store.db.prepare("UPDATE subscription_accounts SET quota_pool_id = NULL WHERE quota_pool_id = ?").run(id);
      this.store.db.prepare("DELETE FROM quota_pools WHERE id = ?").run(id);
    });
    return { deleted: id };
  }

  private poolInstanceIds(poolId: string, accountIds: string[]): string[] {
    const direct = this.store.db
      .prepare("SELECT id FROM executor_instances WHERE quota_pool_id = ?")
      .all(poolId) as unknown as { id: string }[];
    const ids = new Set(direct.map((row) => row.id));
    for (const accountId of accountIds) {
      const rows = this.store.db
        .prepare("SELECT id FROM executor_instances WHERE subscription_account_id = ?")
        .all(accountId) as unknown as { id: string }[];
      rows.forEach((row) => ids.add(row.id));
    }
    return [...ids];
  }

  /**
   * 给 B2/B3 的数据供给。账本语义不在这里：A4 只保证对象和供给是全的，
   * 观测值带年龄，账本自己决定还值不值得信。
   */
  quotaPoolSupply(id: string): QuotaPoolSupply {
    const pool = this.getQuotaPool(id);
    const accounts = pool.account_ids.map((accountId) => this.getSubscriptionAccount(accountId));
    const now = Date.parse(this.now());
    return {
      pool,
      accounts,
      instance_ids: pool.instance_ids,
      windows: accounts.flatMap((account) =>
        account.windows.map((window) => ({
          account_id: account.id,
          harness: account.harness,
          window,
          observed_age_seconds:
            window.observed_at === null
              ? null
              : Math.max(0, Math.floor((now - Date.parse(window.observed_at)) / 1000)),
        })),
      ),
      generated_at: this.now(),
    };
  }

  /** 实例花的是哪个池（直接挂的优先，其次账号的池）。账本归集消耗时调这个。 */
  quotaPoolForInstance(instanceId: string): string | null {
    const instance = this.getInstance(instanceId);
    if (instance.quota_pool_id !== null) return instance.quota_pool_id;
    if (instance.subscription_account_id === null) return null;
    return this.getSubscriptionAccount(instance.subscription_account_id).quota_pool_id;
  }

  createSubscriptionAccount(body: {
    name: string;
    harness: string;
    account_hint?: string | null | undefined;
    plan?: string | null | undefined;
    quota_pool_id?: string | null | undefined;
    windows?: SubscriptionQuotaWindow[] | undefined;
  }): SubscriptionAccountView {
    const providerId = officialSubscriptionProviderId(body.harness);
    if (this.providerRow(providerId) === undefined) {
      throw new HttpError(
        ERROR_CODES.PROVIDER_INVALID,
        loc(`${body.harness} 没有官方订阅，建不了订阅账号`, `${body.harness} has no official subscription, so no subscription account can be created`),
        loc("dsh 和 Hermes 是 API Key 的家，额度在供应商那边，不在这里编账号", "dsh and Hermes are API-key executors; their quota lives with the provider, and no account gets invented here"),
      );
    }
    if (body.quota_pool_id !== null && body.quota_pool_id !== undefined) this.getQuotaPool(body.quota_pool_id);
    const id = `acct_${randomUUID()}`;
    const now = this.now();
    this.store.db
      .prepare(
        `INSERT INTO subscription_accounts
           (id, name, harness, provider_id, account_hint, plan, quota_pool_id, windows_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        body.name,
        body.harness,
        providerId,
        body.account_hint ?? null,
        body.plan ?? null,
        body.quota_pool_id ?? null,
        JSON.stringify(body.windows ?? []),
        now,
        now,
      );
    return this.getSubscriptionAccount(id);
  }

  listSubscriptionAccounts(): SubscriptionAccountView[] {
    const rows = this.store.db.prepare("SELECT id FROM subscription_accounts ORDER BY harness, name").all() as unknown as { id: string }[];
    return rows.map((row) => this.getSubscriptionAccount(row.id));
  }

  getSubscriptionAccount(id: string): SubscriptionAccountView {
    const row = this.store.db.prepare("SELECT * FROM subscription_accounts WHERE id = ?").get(id) as
      | {
          id: string; name: string; harness: string; provider_id: string; account_hint: string | null;
          plan: string | null; quota_pool_id: string | null; windows_json: string;
          created_at: string; updated_at: string;
        }
      | undefined;
    if (row === undefined) throw new HttpError(ERROR_CODES.PROVIDER_NOT_FOUND, loc(`订阅账号不存在：${id}`, `Subscription account doesn't exist: ${id}`), null);
    const instances = this.store.db
      .prepare("SELECT id FROM executor_instances WHERE subscription_account_id = ?")
      .all(id) as unknown as { id: string }[];
    const { windows_json, ...rest } = row;
    return { ...rest, windows: parseJson(windows_json, []), instance_ids: instances.map((i) => i.id) };
  }

  patchSubscriptionAccount(id: string, body: Record<string, unknown>): SubscriptionAccountView {
    const before = this.getSubscriptionAccount(id);
    const after = { ...before, ...body, updated_at: this.now() } as SubscriptionAccountView;
    if (after.quota_pool_id !== null) this.getQuotaPool(after.quota_pool_id);
    this.store.db
      .prepare(
        `UPDATE subscription_accounts SET name = ?, account_hint = ?, plan = ?, quota_pool_id = ?,
           windows_json = ?, updated_at = ? WHERE id = ?`,
      )
      .run(after.name, after.account_hint, after.plan, after.quota_pool_id, JSON.stringify(after.windows), after.updated_at, id);
    return this.getSubscriptionAccount(id);
  }

  deleteSubscriptionAccount(id: string): { deleted: string } {
    this.getSubscriptionAccount(id);
    this.store.transaction(() => {
      this.store.db.prepare("UPDATE executor_instances SET subscription_account_id = NULL WHERE subscription_account_id = ?").run(id);
      this.store.db.prepare("DELETE FROM subscription_accounts WHERE id = ?").run(id);
    });
    return { deleted: id };
  }

  /* ------------------------------------------------------------ 影响预览 */

  /**
   * 一组实例牵动谁：会话、团队、使命、排队任务、正在跑的轮次。
   * 团队靠成员会话和父会话两条边找，使命靠 sessions.mission_id。
   * B/C 线的表形要是变了，这里是唯一要跟着改的地方。
   */
  impactOfInstances(instanceIds: string[], notes: string[] = []): ChangeImpact {
    const instances = instanceIds
      .map((id) => this.instanceRow(id))
      .filter((row): row is InstanceRow => row !== undefined)
      .map((row) => ({ id: row.id, name: row.name, harness: row.harness, enabled: row.enabled === 1 }));
    if (instanceIds.length === 0) {
      return { instances, sessions: [], teams: [], missions: [], queued_tasks: [], running_turns: 0, notes };
    }
    const marks = instanceIds.map(() => "?").join(", ");
    const sessions = this.store.db
      .prepare(
        `SELECT s.id, s.title, s.status, s.harness_session_id, s.mission_id, b.instance_id
           FROM session_instance_bindings b JOIN sessions s ON s.id = b.session_id
          WHERE b.instance_id IN (${marks})`,
      )
      .all(...instanceIds) as unknown as {
      id: string; title: string; status: string; harness_session_id: string | null;
      mission_id: string | null; instance_id: string;
    }[];
    const sessionIds = sessions.map((session) => session.id);
    const inSessions = sessionIds.length > 0 ? sessionIds.map(() => "?").join(", ") : "NULL";
    const teams =
      sessionIds.length === 0
        ? []
        : (this.store.db
            .prepare(
              `SELECT DISTINCT t.id, t.name, t.status FROM teams t
                WHERE t.parent_session_id IN (${inSessions})
                   OR t.id IN (SELECT team_id FROM team_members WHERE session_id IN (${inSessions}))`,
            )
            .all(...sessionIds, ...sessionIds) as unknown as { id: string; name: string; status: string }[]);
    const missionIds = [...new Set(sessions.map((s) => s.mission_id).filter((v): v is string => v !== null))];
    const missions =
      missionIds.length === 0
        ? []
        : (this.store.db
            .prepare(`SELECT id, title, status FROM missions WHERE id IN (${missionIds.map(() => "?").join(", ")})`)
            .all(...missionIds) as unknown as { id: string; title: string; status: string }[]);
    const queued =
      teams.length === 0
        ? []
        : (this.store.db
            .prepare(
              `SELECT id, team_id, title, status FROM team_tasks
                WHERE team_id IN (${teams.map(() => "?").join(", ")})
                  AND status IN ('pending', 'blocked', 'ready', 'paused')`,
            )
            .all(...teams.map((team) => team.id)) as unknown as {
            id: string; team_id: string; title: string; status: string;
          }[]);
    const running =
      sessionIds.length === 0
        ? { n: 0 }
        : (this.store.db
            .prepare(`SELECT COUNT(*) AS n FROM turns WHERE status = 'running' AND session_id IN (${inSessions})`)
            .get(...sessionIds) as { n: number });
    return {
      instances,
      sessions: sessions.map((session) => ({
        id: session.id,
        title: session.title,
        instance_id: session.instance_id,
        status: session.status,
        has_native_session: session.harness_session_id !== null,
        applies: "next_run" as const,
      })),
      teams,
      missions,
      queued_tasks: queued,
      running_turns: running.n,
      notes,
    };
  }

  /* ------------------------------------------------------------ 受管配置 */

  private currentConfigFiles(instance: ExecutorInstanceView): Record<string, string | null> {
    const support = HARNESS_PROVIDER_SUPPORT[instance.harness];
    const relative = support?.managed_config.relative_path;
    if (relative === null || relative === undefined || instance.home_path === null) return {};
    const path = join(instance.home_path, relative);
    return { [relative]: existsSync(path) ? readFileSync(path, "utf8") : null };
  }

  private driftOf(
    instance: ExecutorInstanceView,
    relativePaths: string[],
  ): { relative_path: string; drift: "none" | "external_change" | "missing" | "never_applied"; baseline_hash: string | null; current_hash: string | null; current: string | null }[] {
    return relativePaths.map((relative) => {
      const baseline = this.store.db
        .prepare("SELECT baseline_hash FROM managed_config_files WHERE instance_id = ? AND relative_path = ?")
        .get(instance.id, relative) as { baseline_hash: string } | undefined;
      const path = instance.home_path === null ? null : join(instance.home_path, relative);
      const current = path !== null && existsSync(path) ? readFileSync(path, "utf8") : null;
      const currentHash = current === null ? null : configHash(instance.harness, current);
      const drift =
        baseline === undefined
          ? current !== null && instance.home.mode !== "managed"
            ? ("external_change" as const) // 外部/共享目录里已有的文件不是我们写的，按漂移问用户
            : ("never_applied" as const)
          : current === null
            ? ("missing" as const)
            : currentHash === baseline.baseline_hash
              ? ("none" as const)
              : ("external_change" as const);
      return {
        relative_path: relative,
        drift,
        baseline_hash: baseline?.baseline_hash ?? null,
        current_hash: currentHash,
        current,
      };
    });
  }

  managedConfigPlan(instanceId: string): ManagedConfigPlanView {
    const instance = this.getInstance(instanceId);
    const provider = this.getProvider(instance.provider_id);
    const generated = generateNativeConfig(instance, provider, this.currentConfigFiles(instance));
    const support = HARNESS_PROVIDER_SUPPORT[instance.harness]!;
    const drift = this.driftOf(instance, generated.files.map((file) => file.relative_path));
    const files = generated.files.map((file, index) => {
      const state = drift[index]!;
      const diff = unifiedDiff(state.current, file.content, file.relative_path);
      return {
        relative_path: file.relative_path,
        format: file.format,
        drift: state.drift,
        baseline_hash: state.baseline_hash,
        current_hash: state.current_hash,
        diff,
        changed: diff !== "",
        preserves_comments: support.managed_config.preserves_comments,
        preserves_unknown_fields: support.managed_config.preserves_unknown_fields,
        limitations: file.limitations,
      };
    });
    const hasDrift = files.some((file) => file.drift === "external_change" || file.drift === "missing");
    return {
      instance_id: instanceId,
      harness: instance.harness,
      state: generated.state,
      reason: generated.reason,
      files,
      impact: this.impactOfInstances([instanceId], [localized(loc("受管配置下一轮生效，正在跑的轮次不受影响。", "The managed configuration takes effect next turn; a turn already running isn't affected."))]),
      drift_choices: hasDrift
        ? [
            {
              id: "accept_external",
              label: localized(loc("以外部为准", "Keep the external version")),
              consequence: localized(loc("文件现在的内容成为新基线，能确定的字段（模型、Base URL）同步回设置，其余留在文件里。", "What the file holds now becomes the new baseline. Fields that can be determined (model, Base URL) sync back into Settings, and the rest stays in the file.")),
            },
            {
              id: "restore_managed",
              label: localized(loc("恢复受管", "Restore managed")),
              consequence: localized(loc("按设置里的值重新生成，外部改动被覆盖。覆盖前的内容进配置历史，能回滚。", "Regenerate from the values in Settings, overwriting the external changes. What was there before goes into configuration history, so it can roll back.")),
            },
            {
              id: "manual_merge",
              label: localized(loc("手动合并", "Merge by hand")),
              consequence: localized(loc("你给合并好的内容，服务端校验通过后写入并作为新基线。", "You provide the merged content; once the server validates it, it gets written and becomes the new baseline.")),
            },
          ]
        : [],
    };
  }

  /**
   * 应用受管配置。有漂移又没给三选一就 409，绝不静默覆盖外部改动。
   */
  applyManagedConfig(
    instanceId: string,
    options: {
      drift_resolution?: DriftResolution | undefined;
      merged_files?: { relative_path: string; content: string }[] | undefined;
      reason?: string;
      confirm?: boolean | undefined;
      /** 内部自动应用（实例创建/首次运行）是 system，界面手动是 owner。 */
      actor?: string;
    } = {},
  ): { state: string; reason: string | null; version: number | null; notes: string[] } {
    gateExecution(this.store, { action: "external_config_write", actor: options.actor ?? "owner", objectKind: "instance", objectId: instanceId, confirmed: options.confirm === true, detail: { operation: "apply_managed_config", reason: options.reason ?? null } });
    const instance = this.getInstance(instanceId);
    if (instance.home.mode === "shared_with") {
      return { state: "shared_home", reason: localized(loc("这个实例共享别的实例的 home，配置由主人实例管。去主人实例那里应用，或者给它自己的 home。", "This instance shares another instance's home, and the owner instance manages the configuration. Apply it there, or give this one a home of its own.")), version: null, notes: [] };
    }
    const provider = this.getProvider(instance.provider_id);
    const generated = generateNativeConfig(instance, provider, this.currentConfigFiles(instance));
    if (generated.state !== "ready" || instance.home_path === null) {
      return { state: generated.state, reason: generated.reason, version: null, notes: [] };
    }
    const drift = this.driftOf(instance, generated.files.map((file) => file.relative_path));
    const drifted = drift.filter((file) => file.drift === "external_change" || file.drift === "missing");
    const notes: string[] = [];
    let dbUpdates: (() => void) | null = null;
    let files = generated.files.map((file) => ({ relative_path: file.relative_path, content: file.content }));

    if (drifted.length > 0) {
      const resolution = options.drift_resolution;
      if (resolution === undefined) {
        throw new HttpError(
          ERROR_CODES.CONFIG_DRIFT,
          loc("受管配置被外部改过，先三选一", "The managed configuration was changed externally; make the three-way choice first"),
          loc("以外部为准 / 恢复受管 / 手动合并。NexusCore 不会替你选，也不会静默覆盖。", "External wins, restore managed, or manual merge. NexusCore won't pick for you, and it won't silently overwrite anything."),
          { instance_id: instanceId, files: drifted.map((file) => ({ relative_path: file.relative_path, drift: file.drift })) },
        );
      }
      if (resolution === "accept_external") {
        files = generated.files.map((file, index) => {
          const state = drift[index]!;
          if (state.current === null) {
            notes.push(localized(loc(`${file.relative_path} 在外部被删了，按设置重新生成`, `${file.relative_path} was deleted externally, so it regenerated from Settings`)));
            return { relative_path: file.relative_path, content: file.content };
          }
          const extracted = extractExternalChanges(instance.harness, file.relative_path, state.current);
          notes.push(...extracted.notes);
          if (extracted.model !== null) {
            instance.defaults.model = extracted.model;
          }
          if (extracted.base_url !== null) {
            if (provider.instance_count > 1) {
              notes.push(localized(loc("Base URL 没同步回供应商：还有别的实例在用它，一个实例的外部改动不该悄悄改掉大家的", "The Base URL didn't sync back to the provider: other instances still use it, and one instance's external change shouldn't quietly change everyone's")));
            } else {
              provider.base_url = checkUrl(extracted.base_url, "Base URL");
            }
          }
          return { relative_path: file.relative_path, content: state.current };
        });
        dbUpdates = () => {
          this.writeProviderRow({ ...provider, updated_at: this.now() });
          this.writeInstanceRow({ ...instance, updated_at: this.now() });
        };
      } else if (resolution === "restore_managed") {
        // 恢复 = 按设置重新生成，基底用上一版历史而不是被改过的文件，
        // 不然外部加的未知字段会被「保留未知字段」原样带回来，恢复了个寂寞。
        const last = this.latestHistory(instanceId);
        const base: Record<string, string | null> = {};
        for (const file of last?.files ?? []) base[file.relative_path] = file.content;
        const restored = generateNativeConfig(instance, provider, base);
        files = restored.files.map((file) => ({ relative_path: file.relative_path, content: file.content }));
        notes.push(localized(loc("外部改动已进配置历史，想找回来可以回滚到上一版", "The external changes are in configuration history; roll back to the previous version to get them back")));
        dbUpdates = () => {
          this.recordHistory(
            instanceId,
            drift.filter((f) => f.current !== null).map((f) => ({ relative_path: f.relative_path, content: f.current! })),
            localized(loc("漂移恢复前的外部内容", "External content before drift recovery")),
          );
        };
      } else {
        const merged = new Map((options.merged_files ?? []).map((file) => [file.relative_path, file.content]));
        files = generated.files.map((file) => {
          const content = merged.get(file.relative_path);
          if (content === undefined) {
            throw new HttpError(ERROR_CODES.CONFIG_INVALID, loc(`手动合并缺了 ${file.relative_path} 的内容`, `The manual merge is missing the contents of ${file.relative_path}`), null);
          }
          this.validateConfigContent(file.format, content);
          return { relative_path: file.relative_path, content };
        });
        notes.push(localized(loc("手动合并的内容校验通过，成为新基线", "The hand-merged content passed validation and became the new baseline")));
      }
    }

    // 全成或全回滚：文件先写，数据库更新和基线同一个事务，失败还原文件。
    const writes = files.map((file) => ({ path: join(instance.home_path!, file.relative_path), content: file.content, restricted: true }));
    const snapshots = writes.map((w) => ({ path: w.path, content: existsSync(w.path) ? readFileSync(w.path, "utf8") : null }));
    let version: number;
    try {
      writeFilesWithRollback(writes, this.fault);
      this.fault?.("config-db");
      version = this.store.transaction(() => {
        dbUpdates?.();
        return this.recordApplied(instanceId, files, options.reason ?? localized(loc("手动应用", "Applied by hand")));
      });
    } catch (error) {
      for (const snap of snapshots) {
        try {
          if (snap.content === null) rmSync(snap.path, { force: true });
          else writeFileSync(snap.path, snap.content, { encoding: "utf8", mode: 0o600 });
        } catch { /* 回滚尽力而为 */ }
      }
      throw error instanceof HttpError ? error : new HttpError(ERROR_CODES.CONFIG_WRITE_FAILED, loc("受管配置没写成，已经回滚", "The managed configuration didn't write and has been rolled back"), null);
    }
    return { state: "applied", reason: null, version, notes };
  }

  private validateConfigContent(format: "json" | "yaml", content: string): void {
    if (format === "json") {
      try {
        JSON.parse(content);
      } catch {
        throw new HttpError(ERROR_CODES.CONFIG_INVALID, loc("合并后的内容不是合法 JSON", "The merged contents aren't valid JSON"), null);
      }
      return;
    }
    const problems = yamlProblems(content);
    if (problems.length > 0) {
      throw new HttpError(ERROR_CODES.CONFIG_INVALID, loc("合并后的 YAML 没过校验", "The merged YAML didn't pass validation"), problems.join("；"));
    }
  }

  private latestHistory(instanceId: string): { version: number; files: { relative_path: string; content: string }[] } | null {
    const row = this.store.db
      .prepare("SELECT version, files_json FROM managed_config_versions WHERE instance_id = ? ORDER BY version DESC LIMIT 1")
      .get(instanceId) as { version: number; files_json: string } | undefined;
    return row === undefined ? null : { version: row.version, files: parseJson(row.files_json, []) };
  }

  private recordHistory(
    instanceId: string,
    files: { relative_path: string; content: string }[],
    reason: string,
  ): number {
    if (files.length === 0) return this.latestHistory(instanceId)?.version ?? 0;
    const version = (this.latestHistory(instanceId)?.version ?? 0) + 1;
    let redactions = false;
    const stored = files.map((file) => {
      const redacted = redactConfigText(file.content);
      redactions ||= redacted.redacted;
      return { relative_path: file.relative_path, content: redacted.text };
    });
    this.store.db
      .prepare(
        `INSERT INTO managed_config_versions (id, instance_id, version, reason, files_json, contains_redactions, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(`cfgv_${randomUUID()}`, instanceId, version, reason, JSON.stringify(stored), redactions ? 1 : 0, this.now());
    // 保守默认保留 30 版（任务书拍板项的推荐默认）；A5 起设置里可调，
    // 这里真读那个设置——只存不读的设置项是摆设。
    let keep = CONFIG_HISTORY_KEEP;
    try {
      const row = this.store.db.prepare("SELECT value_json FROM settings_defaults WHERE key = 'config_history_keep'").get() as { value_json: string } | undefined;
      const value = row === undefined ? null : (JSON.parse(row.value_json) as unknown);
      if (typeof value === "number" && value >= 1 && value <= 200) keep = Math.trunc(value);
    } catch { /* 设置表还没建（裸建 ProviderService 的单测）就用默认 */ }
    this.store.db
      .prepare(
        `DELETE FROM managed_config_versions WHERE instance_id = ? AND version NOT IN
           (SELECT version FROM managed_config_versions WHERE instance_id = ? ORDER BY version DESC LIMIT ?)`,
      )
      .run(instanceId, instanceId, keep);
    return version;
  }

  private recordApplied(
    instanceId: string,
    files: { relative_path: string; content: string }[],
    reason: string,
  ): number {
    const version = this.recordHistory(instanceId, files, reason);
    const harness = this.getInstance(instanceId).harness;
    for (const file of files) {
      this.store.db
        .prepare(
          `INSERT INTO managed_config_files (instance_id, relative_path, baseline_hash, version, applied_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(instance_id, relative_path) DO UPDATE SET
             baseline_hash = excluded.baseline_hash, version = excluded.version, applied_at = excluded.applied_at`,
        )
        .run(instanceId, file.relative_path, configHash(harness, file.content), version, this.now());
    }
    return version;
  }

  configHistory(instanceId: string) {
    this.getInstance(instanceId);
    const rows = this.store.db
      .prepare("SELECT * FROM managed_config_versions WHERE instance_id = ? ORDER BY version DESC")
      .all(instanceId) as unknown as {
      id: string; instance_id: string; version: number; reason: string; files_json: string;
      contains_redactions: number; created_at: string;
    }[];
    return rows.map((row) => ({
      id: row.id,
      instance_id: row.instance_id,
      version: row.version,
      reason: row.reason,
      files: (parseJson(row.files_json, []) as { relative_path: string; content: string }[]).map((file) => ({
        relative_path: file.relative_path,
        hash: sha256(file.content),
        bytes: Buffer.byteLength(file.content),
      })),
      contains_redactions: row.contains_redactions === 1,
      created_at: row.created_at,
    }));
  }

  rollbackConfig(instanceId: string, version?: number, confirm?: boolean): { version: number; notes: string[] } {
    gateExecution(this.store, { action: "external_config_write", actor: "owner", objectKind: "instance", objectId: instanceId, confirmed: confirm === true, detail: { operation: "rollback_managed_config", version: version ?? null } });
    const instance = this.getInstance(instanceId);
    if (instance.home_path === null) {
      throw new HttpError(ERROR_CODES.CONFIG_INVALID, loc("这个实例没有受管 home", "This instance has no managed home"), null);
    }
    const rows = this.store.db
      .prepare("SELECT * FROM managed_config_versions WHERE instance_id = ? ORDER BY version DESC")
      .all(instanceId) as unknown as { version: number; files_json: string; contains_redactions: number }[];
    const target = version === undefined ? rows[1] : rows.find((row) => row.version === version);
    if (target === undefined) {
      throw new HttpError(ERROR_CODES.CONFIG_INVALID, loc("没有可以回滚的版本", "There's no version to roll back to"), loc("配置历史里至少要有两版，或者指定一个存在的版本号", "The configuration history needs at least two versions, or name a version that exists"));
    }
    const files = parseJson(target.files_json, []) as { relative_path: string; content: string }[];
    writeFilesWithRollback(
      files.map((file) => ({ path: join(instance.home_path!, file.relative_path), content: file.content, restricted: true })),
      this.fault,
    );
    const newVersion = this.recordApplied(instanceId, files, localized(loc(`回滚到第 ${target.version} 版`, `Rolled back to version ${target.version}`)));
    return {
      version: newVersion,
      notes: [
        localized(loc(`已回滚到第 ${target.version} 版的内容，并记成新的一版（历史不改写）。`, `Rolled back to version ${target.version}'s content and recorded it as a new version (history doesn't get rewritten).`)),
        ...(target.contains_redactions === 1
          ? [localized(loc("这一版历史里有遮盖过的秘密字段；凭据本来就在轮次开始时重新注入，所以不影响运行。", "This version of the history holds masked secret fields; credentials get injected again when a turn starts anyway, so runs aren't affected."))]
          : []),
        localized(loc("设置里的供应商/实例字段没有跟着回滚——回滚的是文件，下次应用配置会按设置重新生成。", "The provider and instance fields in Settings didn't roll back with it — the file is what rolled back, and the next configuration apply regenerates from Settings.")),
      ],
    };
  }

  /* ------------------------------------------------------ 会话绑定与运行 */

  bindSession(sessionId: string, instanceId: string): { session_id: string; instance_id: string } {
    const instance = this.getInstance(instanceId);
    const session = this.store.db.prepare("SELECT * FROM sessions WHERE id = ?").get(sessionId) as
      | { id: string; harness: string; harness_session_id: string | null; harness_locked: number; status: string }
      | undefined;
    if (session === undefined) throw new HttpError(ERROR_CODES.SESSION_NOT_FOUND, loc(`会话不存在：${sessionId}`, `Session doesn't exist: ${sessionId}`), null);
    if (session.harness !== instance.harness) {
      throw new HttpError(
        ERROR_CODES.PROVIDER_INVALID,
        loc(`会话是 ${session.harness} 的，实例「${instance.name}」是 ${instance.harness} 的`, `The session belongs to ${session.harness}, and instance “${instance.name}” belongs to ${instance.harness}`),
        loc("先换执行器，或者直接用实例开新会话", "Switch executors first, or open a new session with the instance"),
      );
    }
    if (session.status === "running") {
      throw new HttpError(ERROR_CODES.SESSION_BUSY, loc("会话正在跑，跑完再换实例", "The session is running; switch instances after it finishes"), null);
    }
    const existing = this.instanceForSession(sessionId);
    if (existing !== null && existing !== instanceId && (session.harness_session_id !== null || session.harness_locked === 1)) {
      throw new HttpError(
        ERROR_CODES.SESSION_HARNESS_LOCKED,
        loc("这个会话已经有原生会话了，不能直接换实例", "This session already has a native session, so the instance can't just be swapped"),
        loc("原生 id 在另一个 home 里大概率不存在，硬换会串会话或报错。用显式交接开新会话（交接包带约束和进度）。", "The native id most likely doesn't exist in another home, and forcing the swap would cross sessions or error out. Use an explicit handoff to open the new session."),
      );
    }
    this.store.db
      .prepare(
        `INSERT INTO session_instance_bindings (session_id, instance_id, bound_at) VALUES (?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET instance_id = excluded.instance_id, bound_at = excluded.bound_at`,
      )
      .run(sessionId, instanceId, this.now());
    return { session_id: sessionId, instance_id: instanceId };
  }

  unbindSession(sessionId: string): { session_id: string; instance_id: null } {
    this.store.db.prepare("DELETE FROM session_instance_bindings WHERE session_id = ?").run(sessionId);
    return { session_id: sessionId, instance_id: null };
  }

  instanceForSession(sessionId: string): string | null {
    const row = this.store.db
      .prepare("SELECT instance_id FROM session_instance_bindings WHERE session_id = ?")
      .get(sessionId) as { instance_id: string } | undefined;
    return row?.instance_id ?? null;
  }

  /**
   * 轮次开始前的运行准备：漂移闸、凭据解析、原生形态注入。
   *
   * 没绑实例的旧会话回 null，适配器走原来的路。绑了的会话在这里把
   * 「保存的配置」变成「子进程真收到的东西」；做不到的注入当场报错，
   * 不让轮次带着错的供应商跑出去。
   */
  prepareSessionRun(sessionId: string): PreparedInstanceRun | null {
    const instanceId = this.instanceForSession(sessionId);
    if (instanceId === null) return null;
    const instance = this.getInstance(instanceId);
    if (!instance.enabled) {
      throw new HttpError(ERROR_CODES.HARNESS_NOT_LOGGED_IN, loc(`实例「${instance.name}」被禁用了`, `Instance “${instance.name}” is disabled`), loc("在设置里启用它，或者换个实例", "Enable it in Settings, or pick another instance"));
    }
    const provider = this.getProvider(instance.provider_id);
    const support = HARNESS_PROVIDER_SUPPORT[instance.harness]!;
    if (support.blocked_reason !== null && !provider.official) {
      throw new HttpError(ERROR_CODES.PROVIDER_UNSUPPORTED_FOR_HARNESS, loc(`${instance.harness} 的自定义供应商还没放行`, `Custom providers aren't allowed for ${instance.harness} yet`), support.blocked_reason);
    }

    // 运行前漂移闸：用户在终端改过受管配置就停下来，不静默覆盖也不假装没看见。
    const relative = support.managed_config.relative_path;
    let configFiles: string[] = [];
    if (!provider.official && instance.home.mode !== "shared_with" && relative !== null && instance.home_path !== null) {
      const [state] = this.driftOf(instance, [relative]);
      if (state!.drift === "external_change" || state!.drift === "missing") {
        throw new HttpError(
          ERROR_CODES.CONFIG_DRIFT,
          loc(`实例「${instance.name}」的受管配置被外部改过，这一轮先不跑`, `Instance “${instance.name}”'s managed configuration was changed externally, so this turn won't run yet`),
          loc("去设置里三选一（以外部为准/恢复受管/手动合并）再发。NexusCore 不会静默覆盖你的改动，也不会假装它不存在。", "Make the three-way choice in Settings (external wins, restore managed, manual merge), then send again. NexusCore won't silently overwrite your changes, and it won't pretend they aren't there."),
          { instance_id: instanceId, relative_path: relative },
        );
      }
      if (state!.drift === "never_applied") this.applyManagedConfig(instanceId, { reason: localized(loc("首次运行前应用", "Applied before the first run")), actor: "system" });
      configFiles = [join(instance.home_path, relative)];
    }

    const notes: string[] = [];
    const useInstanceProxy = instance.request_overrides.proxy !== null;
    const effectiveProxy = useInstanceProxy ? instance.request_overrides.proxy : provider.request_overrides.proxy;
    const effectiveProxyCredRef = useInstanceProxy
      ? (instance.request_overrides.proxy_credential_ref ?? null)
      : (instance.request_overrides.proxy_credential_ref ?? provider.request_overrides.proxy_credential_ref ?? null);
    const proxySecret = effectiveProxy !== null && effectiveProxyCredRef !== null
      ? this.credentials.resolve(effectiveProxyCredRef)
      : null;
    const overrides = {
      timeout_ms: instance.request_overrides.timeout_ms ?? provider.request_overrides.timeout_ms,
      retries: instance.request_overrides.retries ?? provider.request_overrides.retries,
      proxy: injectProxyAuth(effectiveProxy, proxySecret),
    };
    if (effectiveProxy !== null && effectiveProxyCredRef !== null && proxySecret !== null) {
      notes.push(localized(loc("代理认证凭据已按需注入本轮子进程 env（未落盘、未进日志或 argv）。", "Proxy auth credential was injected on demand into this turn's child env (never written to disk, logs, or argv).")));
    }
    // 重试次数现在真消费（2026-12-20 cc-haha 真测后）：runtime 拿它定
    // 原生续接连败几次才带交接新建，团队 worker 拿它封顶唤醒重试。
    // 哪类错误可重试是断路器那套分类说了算，这里只把上限带出去。
    const env: Record<string, string> = { ...instance.declared_env, ...proxyEnv(overrides.proxy) };
    const session = this.store.db.prepare("SELECT model FROM sessions WHERE id = ?").get(sessionId) as
      | { model: string | null }
      | undefined;
    const model = session?.model ?? effectiveModel(instance, provider);
    if (instance.harness === "cc-haha" && !provider.official && model === null) {
      throw new HttpError(
        ERROR_CODES.PROVIDER_INVALID,
        loc("这个 cc-haha 实例没选模型", "This cc-haha instance has no model selected"),
        loc("自定义供应商没有默认模型时 cc-haha 会拿它自己记的那个去打这个端点，多半不存在。请给供应商设默认模型或在会话里选一个。", "Without a default model, cc-haha would send whatever model it remembers to this custom endpoint, and it most likely doesn't exist there. Set a default model for the provider, or pick one in the session."),
      );
    }
    let dispose = (): void => undefined;

    if (!provider.official) {
      const ref = instance.credential_ref ?? provider.credential_ref;
      // 库锁着时 resolve 抛 423，原样往上抛——「去解锁」和「没配 Key」是两回事。
      const secret = provider.auth_type === "none" ? null : this.credentials.resolve(ref);
      if (provider.auth_type !== "none" && secret === null) {
        throw new HttpError(
          ERROR_CODES.CREDENTIAL_NOT_SET,
          loc(`供应商「${provider.name}」还没有 API Key`, `Provider “${provider.name}” has no API key yet`),
          loc("在设置里给供应商（或这个实例）录入 Key 再发", "Record a key for the provider (or this instance) in Settings, then send again"),
        );
      }
      switch (instance.harness) {
        case "cc-haha":
        case "claude-code": {
          if (secret !== null) env["ANTHROPIC_API_KEY"] = secret;
          if (provider.base_url !== null) env["ANTHROPIC_BASE_URL"] = provider.base_url;
          if (model !== null) env["ANTHROPIC_MODEL"] = model;
          break;
        }
        case "codex": {
          if (provider.base_url !== null) {
            throw new HttpError(
              ERROR_CODES.PROVIDER_UNSUPPORTED_FOR_HARNESS,
              loc("Codex 的自定义端点还没验通，这一轮不跑", "Codex's custom endpoint hasn't been verified to work, so this turn won't run"),
              loc("A2 实测 OPENAI_BASE_URL 不被 app-server 吃。悄悄忽略它会让你以为在用中转、实际打官方，所以这里明确拒绝。先用官方端点的 Key 或订阅登录。", "A2 measured that the app-server doesn't eat OPENAI_BASE_URL. Ignoring it quietly would leave you thinking you're on a relay while requests actually hit the official endpoint, so it's refused explicitly here. Use an official-endpoint key or a subscription login for now."),
            );
          }
          if (secret !== null) env["CODEX_API_KEY"] = secret;
          break;
        }
        case "dsh": {
          if (provider.base_url === null) {
            // DeepSeek 官方路由：密钥走它自己的变量，模型选中了就由
            // 适配器的 patch 钉 agent-default-model，没选沿用 profile。
            if (secret !== null) env["DEEPSEEK_API_KEY"] = secret;
          } else {
            if (model === null) {
              throw new HttpError(
                ERROR_CODES.PROVIDER_INVALID,
                loc("这个 DSH 实例没选模型", "This DSH instance has no model selected"),
                loc("自定义供应商的 Cordis patch 必须声明模型并钉默认路由，不然 DSH 会拿 DeepSeek 的默认模型去打你的端点。请给供应商设默认模型或在会话里选一个。", "The Cordis patch for a custom provider has to declare a model and pin the default route, or DSH would send DeepSeek's default model to your endpoint. Set a default model for the provider, or pick one in the session."),
              );
            }
            if (secret !== null) env["NEXUSCORE_DSH_API_KEY"] = secret;
          }
          break;
        }
        case "hermes": {
          if (provider.base_url === null) {
            throw new HttpError(
              ERROR_CODES.PROVIDER_INVALID,
              loc("Hermes 的命名供应商要 Base URL", "A named Hermes provider needs a Base URL"),
              loc("config.yaml 的 providers.<id> 没有官方端点可猜。请给供应商填 Base URL（OpenAI 兼容端点优先，Anthropic 协议要 Hermes 自己装好 anthropic 包）。", "providers.<id> in config.yaml has no official endpoint to guess. Give the provider a Base URL — OpenAI-compatible first, since the Anthropic protocol needs Hermes to have its anthropic package installed."),
            );
          }
          if (model === null) {
            throw new HttpError(
              ERROR_CODES.PROVIDER_INVALID,
              loc("这个 Hermes 实例没选模型", "This Hermes instance has no model selected"),
              loc("请给供应商设默认模型或在会话里选一个，不然 Hermes 会拿它自己记的模型去打这个端点。", "Set a default model for the provider, or pick one in the session, or Hermes will send whatever model it remembers to this endpoint."),
            );
          }
          if (secret !== null) env["NEXUSCORE_HERMES_API_KEY"] = secret;
          if (provider.protocol === "anthropic_compat") {
            notes.push(localized(loc("Anthropic 协议要 Hermes 自己装好 anthropic 包；缺着的话它会当场报 ImportError，NexusCore 不替它装依赖。", "The Anthropic protocol needs Hermes to have its anthropic package installed. If it's missing, Hermes fails with ImportError on the spot, and NexusCore won't install its dependencies for it.")));
          }
          break;
        }
        case "mcode": {
          // 区域不带，国内 Key 会被它拿到国际端点去验，直接 401
          // （第六阶段真测抓到）。Base URL 的主机名就是区域证据。
          try {
            const host = provider.base_url ? new URL(provider.base_url).hostname.toLowerCase() : "";
            if (host.endsWith("minimaxi.com")) env["MAVIS_REGION"] = "cn";
            else if (host.endsWith("minimax.io") || host.endsWith("minimax.chat")) env["MAVIS_REGION"] = "global";
          } catch { /* 坏 URL 在供应商校验那层已经拦了 */ }
          if (secret !== null && instance.home_path !== null) {
            dispose = this.materializeMcodeSecret(instance, provider, secret);
          }
          if (!isMinimaxEndpoint(provider)) {
            notes.push(localized(loc("mcode exec 还要求这个数据目录先有 MiniMax 登录或官方 API Key 打底，只有自定义供应商它会退出码 3。报错会原样摆出来，NexusCore 不绕这个门槛。", "mcode exec also wants this data directory to already hold a MiniMax sign-in or an official API key; with only a custom provider it exits 3. The error shows as it came, and NexusCore doesn't work around that gate.")));
          }
          break;
        }
        default:
          throw new HttpError(
            ERROR_CODES.PROVIDER_UNSUPPORTED_FOR_HARNESS,
            loc(`${instance.harness} 的供应商注入还没实现`, `Provider injection for ${instance.harness} isn't implemented yet`),
            support.custom_base_url.note,
          );
      }
    } else {
      notes.push(localized(loc("官方订阅：NexusCore 不注入任何凭据，登录态由官方工具自己管。", "Official subscription: NexusCore injects no credentials, and the official tool manages its own sign-in state.")));
      // spawn 前登录闸：Codex 无凭据照样建线程连 WebSocket 重试，agy 等 60 秒。
      // 认证文件位置已知的家先 stat（只判存在），没登录就当场指路去设置里登录。
      // cc-haha 的 grok OAuth 不在实例 home 里，AG 的文件位置没验过，这两家不拦。
      if (instance.home_path !== null && instance.harness !== "cc-haha") {
        const files = authMethodsFor(instance.harness).flatMap((method) => method.auth_files);
        if (files.length > 0 && !files.some((file) => existsSync(join(instance.home_path!, file)))) {
          throw new HttpError(
            ERROR_CODES.HARNESS_NOT_LOGGED_IN,
            loc(`实例「${instance.name}」还没登录`, `Instance “${instance.name}” isn't logged in yet`),
            loc("在设置里给这个实例点「官方登录」，或者导入你已有的原生配置", "Use “official login” for this instance in Settings, or import the native configuration you already have"),
          );
        }
      }
    }

    return {
      context: {
        instance_id: instanceId,
        provider_id: provider.id,
        provider_protocol: provider.protocol,
        home_path: instance.home_path,
        env,
        model:
          instance.harness === "mcode" && model !== null && !provider.official
            ? mcodeModelRef(provider, model)
            : model,
        provider_run: {
          provider_id: provider.id,
          name: provider.name,
          protocol: provider.protocol,
          base_url: provider.base_url,
          official: provider.official,
          native_id: instance.harness === "mcode" ? mcodeProviderSlug(provider) : providerNativeId(provider),
          models: provider.models,
        },
        config_files: configFiles,
        notes,
        run_timeout_ms: overrides.timeout_ms,
        run_retries: overrides.retries,
      },
      dispose,
    };
  }

  /**
   * 会话现在生效的重试次数（实例优先于供应商），没绑实例/没设回 null
   * 让调用方走默认。团队 worker 每轮失败后现查——设置改了下一轮就
   * 生效，而且查这个不该把凭据物化一遍。
   */
  retriesForSession(sessionId: string): number | null {
    const instanceId = this.instanceForSession(sessionId);
    if (instanceId === null) return null;
    try {
      const instance = this.getInstance(instanceId);
      if (instance.request_overrides.retries !== null) return instance.request_overrides.retries;
      return this.getProvider(instance.provider_id).request_overrides.retries;
    } catch {
      // 实例/供应商被删了：重试上限退回默认，别让 worker 因查设置炸掉。
      return null;
    }
  }

  /**
   * mcode 原生形态要求 apiKey 在 config.yaml 里。持久文件里没有它：
   * 轮次开始时以 0600 物化，轮次结束还原成无密钥版。并发轮次引用计数，
   * 服务端崩溃留下的物化密钥在下次启动时 scrub。
   */
  private materializeMcodeSecret(
    instance: ExecutorInstanceView,
    provider: ProviderView,
    secret: string,
  ): () => void {
    const existing = this.materialized.get(instance.id);
    if (existing !== undefined) {
      existing.count += 1;
      return () => this.releaseMaterialized(instance.id);
    }
    const path = join(instance.home_path!, "config.yaml");
    const original = existsSync(path) ? readFileSync(path, "utf8") : "";
    const generated = generateNativeConfig(instance, provider, { "config.yaml": original || null }, { apiKey: secret });
    writeFilesWithRollback(
      generated.files.map((file) => ({ path: join(instance.home_path!, file.relative_path), content: file.content, restricted: true })),
    );
    this.materialized.set(instance.id, { count: 1, path, original });
    return () => this.releaseMaterialized(instance.id);
  }

  private releaseMaterialized(instanceId: string): void {
    const entry = this.materialized.get(instanceId);
    if (entry === undefined) return;
    entry.count -= 1;
    if (entry.count > 0) return;
    this.materialized.delete(instanceId);
    try {
      writeFileSync(entry.path, entry.original, { encoding: "utf8", mode: 0o600 });
    } catch {
      console.warn(localized(loc(`[nexuscore] mcode 受管配置的密钥 scrub 失败：${entry.path}。请手动检查这个文件。`, `[nexuscore] Scrubbing the key from mcode's managed configuration failed: ${entry.path}. Check this file by hand.`)));
    }
  }

  /**
   * 启动时 scrub 崩溃留下的物化密钥：受管块里的 apiKey 行删掉
   * （custom_provider.<slug>，MiniMax 实例还有 minimax_api，
   * 外加 A4 旧形状 provider.<slug> 一起收拾）。
   * 用户自己在别的供应商块里写的 Key 不动——那是他的文件内容，
   * 漂移检测会把它摆出来问，不该由启动代码悄悄删。
   */
  scrubStaleMaterializedSecrets(): number {
    let scrubbed = 0;
    for (const instance of this.listInstances()) {
      if (instance.harness !== "mcode" || instance.home_path === null) continue;
      const provider = this.providerRow(instance.provider_id);
      if (provider === undefined || provider.official === 1) continue;
      const path = join(instance.home_path, "config.yaml");
      if (!existsSync(path)) continue;
      const view = this.providerView(provider);
      const slug = mcodeProviderSlug(view);
      const text = readFileSync(path, "utf8");
      const managed = new Set([`custom_provider.${slug}.options.apiKey`, `provider.${slug}.options.apiKey`]);
      if (isMinimaxEndpoint(view)) managed.add("minimax_api.apiKey");
      const entries = scanYamlKeys(text).filter((entry) => managed.has(entry.path.join(".")));
      if (entries.length === 0) continue;
      const lines = text.split(/\r?\n/);
      for (const entry of [...entries].reverse()) lines.splice(entry.line, 1);
      writeFileSync(path, lines.join("\n"), { encoding: "utf8", mode: 0o600 });
      scrubbed += 1;
    }
    return scrubbed;
  }
}
