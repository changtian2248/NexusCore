import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, copyFileSync, chmodSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  ERROR_CODES,
  HARNESS_MODEL_SUPPORT,
  HARNESS_NATIVE_SUPPORT,
  HARNESS_PROVIDER_SUPPORT,
  authMethodsFor,
  honestStateOf,
  isPermissionPreset,
  PERMISSION_PRESET_LABELS,
  type ConnectionTestResult,
  type EffectiveConfigView,
  type EffectiveValueView,
  type ExecutorInstanceView,
  type GlobalDefaults,
  type HarnessDescriptor,
  type InstanceCapabilities,
  type MemberInstanceBinding,
  type ModelCatalogEntry,
  type ModelCatalogView,
  type NativeAssetsView,
  type NativeImportPlan,
  type NativeImportResult,
  type ProviderView,
  type SlotCapability,
  type TerminalCommandView,
} from "@nexuscore/contracts";
import type { AuthService } from "../auth/service.js";
import type { Store } from "../db.js";
import { HttpError } from "../errors.js";
import { effectiveModel } from "../providers/native-config.js";
import type { ProviderService } from "../providers/service.js";
import type { AdapterRegistry } from "../registry.js";
import type { SessionRuntime } from "../runtime.js";
import { permissionDeclaration } from "../approvals/permissions.js";
import { stateLabel, type MemoryTakeoverService } from "../memory/takeover.js";
import { assertModelShape, capabilitiesFor } from "./selection.js";
import { currentLocale, localized } from "../locale.js";
import { loc } from "@nexuscore/contracts";

/**
 * A5 的服务端：模型目录、实例真实能力、有效配置、连接测试三档、
 * 原生资产盘点/导入、全局默认、成员引用实例、原生终端命令。
 *
 * 边界：供应商/实例/凭据的增删改在 A4，登录在 A6，这里不复制那套。
 * 这里做的是「设置界面要看懂的东西」——哪些模型真能选、当前有效值
 * 来自哪一级、这条链路到底通到哪一档、隔离目录把什么积累挡在外面。
 *
 * 诚实口径贯穿全文件：目录不全就明说不全，本地检查通过不冒充能跑，
 * 真实调用没确认就绝不真跑，配置文件只数个数不读值。
 */

export interface SettingsServiceDeps {
  store: Store;
  providers: ProviderService;
  auth: AuthService;
  registry: AdapterRegistry;
  runtime: SessionRuntime;
  /** 安装中心的槽位登记（npm 版本槽位）。dsh 的包内特征槽位优先于它。 */
  listInstallSlots?: (harness: string) => { id: string; version: string | null; status: string }[];
  /** C10：接管状态进有效配置和连接测试，设置页不用再去记忆页对。 */
  takeover?: MemoryTakeoverService;
  now?: () => string;
}

const HOME_ENV: Record<string, string> = {
  codex: "CODEX_HOME",
  "claude-code": "CLAUDE_CONFIG_DIR",
  "cc-haha": "CLAUDE_CONFIG_DIR",
  mcode: "MINIMAX_DATA_DIR",
  dsh: "DSH_HOME",
  hermes: "HERMES_HOME",
};

const CLI_NAME: Record<string, string> = {
  codex: "codex",
  "claude-code": "claude",
  mcode: "mcode",
  antigravity: "agy",
  hermes: "hermes",
};

const MAX_IMPORT_FILE_BYTES = 5 * 1024 * 1024;
const MAX_IMPORT_TOTAL_BYTES = 64 * 1024 * 1024;
const SECRET_FILE_NAMES = new Set([
  "auth.json",
  ".credentials.json",
  "grok-oauth.json",
  ".env",
  "providers.json",
  "config.yaml",
  "config.yml",
  "config.toml",
  "settings.json",
  ".claude.json",
]);

interface StoredImportPlan {
  plan: NativeImportPlan;
  home: string;
}

export class SettingsService {
  private readonly deps: SettingsServiceDeps;
  private readonly now: () => string;
  private readonly importPlans = new Map<string, StoredImportPlan>();

  constructor(deps: SettingsServiceDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => new Date().toISOString());
    this.deps.store.db.exec(`
      -- A5 全局默认。就地建表，理由同 providers/schema.ts（并行线不抢迁移号）。
      CREATE TABLE IF NOT EXISTS settings_defaults (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      -- 团队成员引用的实例。独立绑定表，不往 team_members 加列。
      CREATE TABLE IF NOT EXISTS member_instance_bindings (
        member_id TEXT PRIMARY KEY,
        instance_id TEXT NOT NULL,
        bound_at TEXT NOT NULL
      );
    `);
  }

  private async descriptor(harness: string): Promise<HarnessDescriptor> {
    const entry = this.deps.registry.get(harness);
    if (entry === undefined) {
      throw new HttpError(ERROR_CODES.HARNESS_NOT_FOUND, loc(`执行器 ${harness} 不存在`, `Executor ${harness} doesn't exist`), loc("查看 /harnesses", "See /harnesses"));
    }
    return this.deps.registry.describe(entry);
  }

  private adapter(harness: string): unknown {
    return this.deps.registry.get(harness)?.adapter;
  }

  private installSlots(harness: string, descriptor: HarnessDescriptor): SlotCapability[] {
    if (!descriptor.capabilities.slots || this.deps.listInstallSlots === undefined) return [];
    try {
      return this.deps.listInstallSlots(harness).map((slot) => ({
        id: slot.id,
        version: slot.version,
        // 安装登记没有包内特征判据：权限按整家描述符给，basis 里明说。
        permission_modes: [...descriptor.capabilities.permission_modes],
        basis: localized(loc("安装登记（这家没有槽位级特征探测，权限按整家能力给）", "Install registry (this executor has no slot-level feature probe, so permissions follow the whole executor's capabilities)")),
        usable: slot.status !== "broken",
        note: slot.status === "broken" ? localized(loc("安装中心标了这个槽位是坏的", "The install center marked this slot broken")) : null,
      }));
    } catch {
      return [];
    }
  }

  /* ------------------------------------------------------------ 能力 */

  async harnessCapabilities(harness: string, slot: string | null): Promise<InstanceCapabilities> {
    const descriptor = await this.descriptor(harness);
    const resolved = capabilitiesFor(descriptor, this.adapter(harness), slot, this.installSlots(harness, descriptor));
    return {
      harness,
      instance_id: null,
      slot,
      accepts_model: resolved.acceptsModel,
      efforts: resolved.efforts,
      permission_modes: resolved.permissionModes,
      permission_note: resolved.permissionNote,
      slots: resolved.slots.map(({ id, version, permission_modes, basis, usable, note }) => ({
        id, version, permission_modes, basis, usable, note,
      })),
      profiles_supported: descriptor.capabilities.profiles,
      notes: resolved.notes,
    };
  }

  async instanceCapabilities(instanceId: string): Promise<InstanceCapabilities> {
    const instance = this.deps.providers.getInstance(instanceId);
    const view = await this.harnessCapabilities(instance.harness, instance.slot);
    return { ...view, instance_id: instanceId };
  }

  /* -------------------------------------------------------- 模型目录 */

  /**
   * 目录 = 供应商的（拉取+手填，带来源）+ 适配器包内的（去重后补）。
   * 官方订阅没有供应商目录，包内清单也可能只有一个写死的——这时候
   * unavailable_reason 必须把话说明白，界面不许把空目录画成「没有模型」。
   */
  async modelCatalog(harness: string, instance: ExecutorInstanceView | null): Promise<ModelCatalogView> {
    const descriptor = await this.descriptor(harness);
    const support = HARNESS_MODEL_SUPPORT[harness];
    const accepts = support?.accepts_model ?? descriptor.capabilities.models;
    const provider = instance === null ? null : this.deps.providers.getProvider(instance.provider_id);
    const handfillNote =
      localized(loc("手填的模型 ID 会原样传给工具，NexusCore 没验证过它存在——写错会在真调用时被上游拒，不会悄悄换成别的模型。", "A hand-entered model ID goes to the tool exactly as typed, and NexusCore hasn't verified it exists. A typo gets refused by the upstream on the real call; it won't quietly become another model."));
    if (!accepts) {
      return {
        harness,
        instance_id: instance?.id ?? null,
        provider_id: provider?.id ?? null,
        accepts_model: false,
        handfill_allowed: false,
        entries: [],
        fetched_at: null,
        unavailable_reason: localized(support?.catalog_note ?? loc("这家的适配器传不进模型。", "This executor's adapter can't take a model.")),
        handfill_note: localized(loc("这家不能手填：收下一个永远不生效的设置，比不给框更糟。", "No hand-entry here: accepting a setting that never takes effect is worse than not offering the box.")),
      };
    }
    const entries: ModelCatalogEntry[] = [];
    const seen = new Set<string>();
    for (const model of provider?.models ?? []) {
      if (seen.has(model.id)) continue;
      seen.add(model.id);
      entries.push(model);
    }
    // 包内清单只在没有挂非官方供应商时补：挂了中转即使目录为空也不把官方包内模型混进来。
    const bundledUseful = provider === null || provider.official;
    let officialReason: string | null = null;
    const adapter = this.adapter(harness) as { official_model_catalog?: () => Promise<{ entries: ModelCatalogEntry[]; unavailable_reason: string | null }> } | undefined;
    if (bundledUseful && adapter?.official_model_catalog && (provider === null || provider.official)) {
      const official = await adapter.official_model_catalog();
      officialReason = official.unavailable_reason;
      for (const model of official.entries) if (!seen.has(model.id)) { seen.add(model.id); entries.push(model); }
    }
    if (bundledUseful) {
      for (const model of descriptor.models) {
        if (seen.has(model.id)) continue;
        seen.add(model.id);
        entries.push({
          id: model.id,
          label: model.label,
          source: "bundled",
          context_tokens: null,
          max_output_tokens: null,
          multimodal: null,
          efforts: [...descriptor.capabilities.efforts],
          ...(model.is_default === true ? { is_default: true } : {}),
        });
      }
    }
    let reason: string | null = null;
    if (provider !== null && !provider.official && provider.models.length === 0) {
      reason = localized(loc(`供应商「${provider.name}」的目录还没拉过，也没手填。可以点「拉取模型目录」（会向 ${provider.base_url ?? localized(loc("供应商", "the provider"))} 发一次 GET /models，不消耗输出额度），或者直接手填。`, `The catalog for provider “${provider.name}” hasn't been pulled, and nothing's hand-entered either. Pull the model catalog (one GET /models to ${provider.base_url ?? localized(loc("供应商", "the provider"))}, no output quota spent), or hand-enter directly.`));
    } else if (officialReason !== null) {
      reason = officialReason;
    } else if (entries.length === 0) {
      reason = localized(support?.catalog_note ?? null);
    } else if (provider !== null && provider.models_fetched_at === null && provider.models.length > 0) {
      reason = localized(loc("这份目录全是手填的，没向上游核对过。", "This catalog is entirely hand-entered; it hasn't been checked against the upstream."));
    }
    return {
      harness,
      instance_id: instance?.id ?? null,
      provider_id: provider?.id ?? null,
      accepts_model: true,
      handfill_allowed: true,
      entries,
      fetched_at: provider?.models_fetched_at ?? null,
      unavailable_reason: reason,
      handfill_note: handfillNote,
    };
  }

  async instanceModelCatalog(instanceId: string): Promise<ModelCatalogView> {
    const instance = this.deps.providers.getInstance(instanceId);
    return this.modelCatalog(instance.harness, instance);
  }

  /* -------------------------------------------------------- 有效配置 */

  async effectiveConfig(instanceId: string): Promise<EffectiveConfigView> {
    const instance = this.deps.providers.getInstance(instanceId);
    const provider = this.deps.providers.getProvider(instance.provider_id);
    const descriptor = await this.descriptor(instance.harness);
    const support = HARNESS_PROVIDER_SUPPORT[instance.harness];
    const modelSupport = HARNESS_MODEL_SUPPORT[instance.harness];
    const values: EffectiveValueView[] = [];
    const push = (value: EffectiveValueView): void => void values.push(value);

    push({
      key: "harness", label: localized(loc("执行器", "Executor")), value: `${descriptor.name}（${instance.harness}）`,
      source: "instance", source_label: localized(loc("实例", "Instance")), applies: "new_session",
      note: descriptor.version === null ? localized(loc("版本未知：这家没有静态版本来源（A10 补），能力按已验证范围收窄。", "Version unknown: this executor has no static version source (A10 will fill it in), so capabilities narrow to the verified range.")) : localized(loc(`版本 ${descriptor.version}`, `Version ${descriptor.version}`)),
    });
    push({
      key: "slot", label: localized(loc("槽位", "Slot")), value: instance.slot,
      source: instance.slot === null ? "none" : "instance",
      source_label: instance.slot === null ? localized(loc("未设（适配器挑默认槽位）", "Not set (the adapter picks the default slot)")) : localized(loc("实例", "Instance")),
      applies: "new_session", note: instance.profile === null ? null : `Profile：${instance.profile}`,
    });
    push({
      key: "provider", label: localized(loc("供应商", "Provider")),
      value: provider.official ? localized(loc(`${provider.name}（官方订阅）`, `${provider.name} (official subscription)`)) : `${provider.name}（${provider.protocol}）`,
      source: "instance", source_label: localized(loc("实例引用", "Instance reference")), applies: "next_run",
      note: localized(support?.blocked_reason ?? null),
    });
    if (!provider.official) {
      push({
        key: "base_url", label: "Base URL", value: provider.base_url,
        source: provider.base_url === null ? "none" : "provider",
        source_label: provider.base_url === null ? localized(loc("未设（工具自己的官方端点）", "Not set (the tool's own official endpoint)")) : localized(loc(`供应商「${provider.name}」`, `Provider “${provider.name}”`)),
        applies: "next_run",
        note: support === undefined ? null : support.custom_base_url.state === "supported" ? null : localized(support.custom_base_url.note),
      });
      const credential = instance.credential ?? provider.credential;
      push({
        key: "credential", label: "API Key",
        value: provider.auth_type === "none" ? localized(loc("不需要（本地/无认证）", "Not needed (local / no authentication)")) : credential?.set === true ? localized(loc(`已设置 ····${credential.last4 ?? ""}`, `Set ····${credential.last4 ?? ""}`)) : null,
        source: instance.credential?.set === true ? "instance" : credential?.set === true ? "provider" : "none",
        source_label: instance.credential?.set === true ? localized(loc("实例专属 Key（盖过供应商的）", "Instance-specific key (overrides the provider's)")) : credential?.set === true ? localized(loc(`供应商「${provider.name}」`, `Provider “${provider.name}”`)) : localized(loc("未设置", "Not set")),
        applies: "next_run",
        note: localized(loc("只写不读：界面和接口永远只有「已设置 + 末四位」，明文只在拉起子进程那一刻注入。", "Write-only: the interface and the API only ever hold “set + last four”, and the plaintext goes in at the moment the child process starts.")),
      });
    } else {
      push({
        key: "credential", label: localized(loc("登录", "Sign-in")),
        value: localized(loc("官方工具自己管（NexusCore 不注入凭据）", "The official tool manages it (NexusCore injects no credentials)")),
        source: "harness", source_label: localized(loc("官方订阅", "Official subscription")), applies: "next_run",
        note: localized(loc("登录态看连接测试的认证档；真账号登录七家都还没跑过，卡片不会虚报已登录。", "Sign-in state comes from the connection test's authentication tier. No real account sign-in has run for any of the seven yet, and the card won't claim one happened.")),
      });
    }

    const model = effectiveModel(instance, provider);
    const catalogEntry = model === null ? undefined : provider.models.find((m) => m.id === model);
    push({
      key: "model", label: localized(loc("默认模型", "Default model")), value: model,
      source: instance.defaults.model !== null ? "instance" : model !== null ? "provider" : "none",
      source_label:
        instance.defaults.model !== null ? localized(loc("实例默认", "Instance default"))
        : provider.default_model !== null ? localized(loc(`供应商「${provider.name}」默认`, `Provider “${provider.name}” default`))
        : model !== null ? localized(loc("供应商目录里标了默认的条目", "The entry marked default in the provider catalog"))
        : localized(loc("未设（工具自己的默认，NexusCore 不知道是什么）", "Not set (the tool's own default, which NexusCore doesn't know)")),
      applies: "next_run",
      note:
        modelSupport?.accepts_model === false
          ? localized(modelSupport.catalog_note)
          : model === null ? null
          : catalogEntry === undefined ? localized(loc("这个模型不在供应商目录里，按手填对待，未验证。", "This model isn't in the provider catalog, so it counts as hand-entered and unverified."))
          : localized(loc(
              `目录来源：${{ provider_models: "供应商 /models", user_entered: "手填", bundled: "包内清单", official_api: "官方接口" }[catalogEntry.source]}。${modelSupport?.model_channel["zh-CN"] ?? ""}`,
              `Catalog source: ${{ provider_models: "provider /models", user_entered: "hand-entered", bundled: "bundled list", official_api: "official API" }[catalogEntry.source]}. ${modelSupport?.model_channel.en ?? ""}`,
            )),
    });
    push({
      key: "effort", label: localized(loc("默认 effort", "Default effort")), value: instance.defaults.effort,
      source: instance.defaults.effort === null ? "none" : "instance",
      source_label: instance.defaults.effort === null ? localized(loc("未设（不传，工具用自己的默认）", "Not set (not passed; the tool uses its own default)")) : localized(loc("实例默认", "Instance default")),
      applies: "new_session", note: localized(modelSupport?.effort_note ?? null),
    });
    const permissionChoice = instance.defaults.permission_preset;
    const presetInfo = permissionDeclaration(instance.harness);
    push({
      key: "permission", label: localized(loc("默认权限", "Default permissions")),
      value: permissionChoice === null ? null
        : isPermissionPreset(permissionChoice) ? `${localized(PERMISSION_PRESET_LABELS[permissionChoice])} (${permissionChoice})`
        : localized(loc(`原生档 ${permissionChoice}`, `Native mode ${permissionChoice}`)),
      source: permissionChoice === null ? "none" : "instance",
      source_label: permissionChoice === null ? localized(loc("未设（落到推荐默认：工作区内自动、工作区外和网络要批）", "Not set (falls to the recommended default: automatic inside the workspace, approval outside it and for the network)")) : localized(loc("实例默认", "Instance default")),
      applies: "new_session",
      note: permissionChoice !== null && isPermissionPreset(permissionChoice)
        ? localized(presetInfo?.presets[permissionChoice].unsupported
          ?? presetInfo?.presets[permissionChoice].degradation
          ?? loc(
            "统一预设，runtime 每轮按这家的声明映射成原生旗；审批通道：" + (presetInfo?.channel ?? "none") + "。",
            "A unified preset; the runtime maps it to native flags each turn from this executor's declaration. Approval channel: " + (presetInfo?.channel ?? "none") + ".",
          ))
        : localized(loc("统一预设（只读/工作区/每个动作都问/完全放行）和这家的原生档都能选；表达不了的预设建会话时当场拒，不降级假装。", "Unified presets (read only / workspace / ask about every action / full access) and this executor's native modes are both available. A preset it can't express gets refused when the session is created, not downgraded in disguise.")),
    });
    // C10：记忆接管是这个实例能不能在严格模式启动的决定项，设置页必须看得见。
    const takeover = this.deps.takeover?.statusOf({
      harness: instance.harness, descriptor, instanceBound: true, slot: instance.slot,
    }) ?? null;
    if (takeover !== null) {
      push({
        key: "memory_takeover", label: localized(loc("记忆接管（C10）", "Memory takeover (C10)")),
        value: `${stateLabel(takeover.state)} · ${takeover.mode === "strict" ? localized(loc("严格统一", "Strict unified")) : localized(loc("兼容模式", "Compatibility mode"))}`,
        source: "harness", source_label: localized(loc("本机核验推导", "Derived from local verification")), applies: "next_run",
        note: takeover.summary + (takeover.next_steps.length > 0 ? localized(loc(` 下一步：${takeover.next_steps.join("；")}`, ` Next steps: ${takeover.next_steps.join("; ")}`)) : ""),
      });
    }

    const overrides = {
      timeout_ms: instance.request_overrides.timeout_ms ?? provider.request_overrides.timeout_ms,
      retries: instance.request_overrides.retries ?? provider.request_overrides.retries,
      proxy: instance.request_overrides.proxy ?? provider.request_overrides.proxy,
    };
    const overrideSource = (key: "timeout_ms" | "retries" | "proxy"): EffectiveValueView["source"] =>
      instance.request_overrides[key] !== null ? "instance" : provider.request_overrides[key] !== null ? "provider" : "none";
    const proxyHasAuth = instance.request_overrides.proxy !== null
      ? instance.proxy_credential?.set === true
      : (instance.proxy_credential?.set === true || provider.proxy_credential?.set === true);
    push({
      key: "proxy", label: localized(loc("代理", "Proxy")), value: overrides.proxy === null ? null : (proxyHasAuth ? `${overrides.proxy} (auth in vault)` : overrides.proxy), source: overrideSource("proxy"),
      source_label: overrides.proxy === null ? localized(loc("未设（服务端环境里的代理不会透传给子进程）", "Not set (the proxy in the server's environment doesn't pass through to child processes)")) : overrideSource("proxy") === "instance" ? localized(loc("实例", "Instance")) : localized(loc("供应商", "Provider")),
      applies: "next_run", note: localized(loc("只给这个实例的子进程，七家不再全看见服务端的代理；代理认证凭据走凭据库，只在拉起子进程时注入 env。", "Only this instance's child processes get it; the seven executors no longer all see the server's proxy. Proxy auth credentials live in the vault and are injected into env only when spawning.")),
    });
    push({
      key: "timeout", label: localized(loc("请求超时", "Request timeout")), value: overrides.timeout_ms === null ? null : `${overrides.timeout_ms} ms`,
      source: overrideSource("timeout_ms"),
      source_label: overrides.timeout_ms === null ? localized(loc("未设", "Not set")) : overrideSource("timeout_ms") === "instance" ? localized(loc("实例", "Instance")) : localized(loc("供应商", "Provider")),
      applies: "next_run",
      note: overrides.timeout_ms === null ? localized(loc("没设也有界：公共运行时默认四小时，Codex 和 Hermes 还留着各自三十分钟的更紧上限，设了就听你设的。", "Unset still has a bound: the common runtime defaults to four hours, and Codex and Hermes keep their own tighter thirty-minute ceilings. Set one and yours wins.")) : localized(loc("整轮上限，公共运行时真强制；等你审批的时间不算超时。适配器是进程不是 HTTP 请求，所以它不是单次请求超时。", "A whole-turn ceiling the common runtime really enforces; time spent waiting for your approval doesn't count. Adapters are processes, not HTTP requests, so this isn't a single-request timeout.")),
    });
    push({
      key: "retries", label: localized(loc("重试次数", "Retry count")), value: overrides.retries === null ? null : String(overrides.retries),
      source: overrideSource("retries"),
      source_label: overrides.retries === null ? localized(loc("未设", "Not set")) : overrideSource("retries") === "instance" ? localized(loc("实例", "Instance")) : localized(loc("供应商", "Provider")),
      applies: "next_run", note: localized(loc("首发之外自动再试几次（没设默认 2 次，0 = 不自动重试）。只有网络、被杀、超时、原生会话找不到这类瞬时失败会重试，指数退避；限流和额度等窗口重置不吃次数，要你登录/换 Key 的错误直接停下来喊你。你自己在会话里发的消息不会自动重发——失败的轮次可能已经动过工具，重不重发你说了算。", "How many extra automatic attempts beyond the first (2 by default when unset, 0 = no automatic retries). Only transient failures — network errors, killed processes, timeouts, a missing native session — retry, with exponential backoff; rate limits and quota windows don't eat attempts, and errors that need you to log in again or change a key stop right away and ask you. Messages you send yourself in a session are never resent automatically — a failed turn may already have used tools, so whether to resend is your call.")),
    });
    if (instance.subscription_account_id !== null || instance.quota_pool_id !== null) {
      const account = instance.subscription_account_id === null ? null
        : this.deps.providers.listSubscriptionAccounts().find((a) => a.id === instance.subscription_account_id) ?? null;
      const poolId = this.deps.providers.quotaPoolForInstance(instanceId);
      push({
        key: "quota", label: localized(loc("账号与额度池", "Account and quota pool")),
        value: [account === null ? null : localized(loc(`账号「${account.name}」`, `Account “${account.name}”`)), poolId === null ? null : localized(loc(`额度池 ${this.deps.providers.getQuotaPool(poolId).name}`, `Quota pool ${this.deps.providers.getQuotaPool(poolId).name}`))].filter(Boolean).join(" · ") || null,
        source: account === null ? "instance" : "subscription_account",
        source_label: account === null ? localized(loc("实例直接挂池", "Instance attached to the pool directly")) : localized(loc("订阅账号", "Subscription account")),
        applies: "next_run", note: localized(loc("消耗记账和预算闸按这个池归集（B2/B3）。", "Usage accounting and the budget gate collect against this pool (B2/B3).")),
      });
    }
    const envKeys = Object.keys(instance.declared_env);
    if (envKeys.length > 0) {
      push({
        key: "declared_env", label: localized(loc("实例环境变量", "Instance environment variables")), value: envKeys.join("、"),
        source: "instance", source_label: localized(loc("实例声明", "Instance declaration")), applies: "next_run",
        note: localized(loc("只列键名。秘密样子的键名在保存时就被拒了，Key 有它该去的地方。", "Key names only. Secret-looking names get refused at save time; keys have their own place to go.")),
      });
    }

    const paths: EffectiveConfigView["paths"] = [
      {
        label: localized(loc("受管 home", "Managed home")),
        path: instance.home_path,
        note:
          instance.home_path === null ? (support?.isolation === "install_per_home" ? localized(loc("这家的依赖绑在安装 home 里，实例 home 隔离不了（A2 实测），不编假路径。", "This executor ties its dependencies to the install home, so an instance home can't isolate it (A2, measured). No fake path gets invented.")) : localized(loc("这家的隔离形态还没验通，没有受管 home。", "This executor's isolation shape isn't verified yet, so there's no managed home.")))
          : instance.home.mode === "external" ? localized(loc("你显式引用了已有的原生目录：原生记忆、配置漂移和多实例共享都跟着来。", "You explicitly referenced an existing native directory: native memory, configuration drift, and sharing across instances all come with it."))
          : instance.home.mode === "shared_with" ? localized(loc("和另一个实例共享 home（显式选择）。", "Shares a home with another instance (an explicit choice)."))
          : localized(loc("这个实例自己的目录，默认是空的。", "This instance's own directory, empty by default.")),
      },
    ];
    const relativeConfig = support?.managed_config.relative_path ?? null;
    paths.push({
      label: localized(loc("受管配置文件", "Managed configuration file")),
      path: relativeConfig !== null && instance.home_path !== null ? join(instance.home_path, relativeConfig) : null,
      note: localized(support?.managed_config.note ?? null),
    });
    return {
      instance_id: instanceId,
      harness: instance.harness,
      values,
      paths,
      restart_required: false,
      generated_at: this.now(),
    };
  }

  /* ---------------------------------------------------- 连接测试三档 */

  async connectionTest(
    instanceId: string,
    tier: ConnectionTestResult["tier"],
    options: { confirm_real_call?: boolean; model?: string } = {},
  ): Promise<ConnectionTestResult> {
    const instance = this.deps.providers.getInstance(instanceId);
    const provider = this.deps.providers.getProvider(instance.provider_id);
    if (tier === "local") return this.localTest(instance, provider);
    if (tier === "auth") return this.authTest(instance, provider);
    return this.realCallTest(instance, provider, options);
  }

  private result(
    instance: ExecutorInstanceView,
    tier: ConnectionTestResult["tier"],
    checks: ConnectionTestResult["checks"],
    summary: string,
    extra: Partial<ConnectionTestResult> = {},
  ): ConnectionTestResult {
    const verdict =
      extra.verdict ??
      (checks.some((c) => c.state === "fail") ? "fail"
      : checks.some((c) => c.state === "warn" || c.state === "unknown") ? "warn"
      : "pass");
    return {
      instance_id: instance.id, tier, verdict, summary, checks,
      real_call: null, cost_note: null, checked_at: this.now(), ...extra,
    };
  }

  private async localTest(instance: ExecutorInstanceView, provider: ProviderView): Promise<ConnectionTestResult> {
    const descriptor = await this.descriptor(instance.harness);
    const support = HARNESS_PROVIDER_SUPPORT[instance.harness];
    const honest = honestStateOf(descriptor);
    const checks: ConnectionTestResult["checks"] = [];
    checks.push({
      id: "installed", label: localized(loc("工具装了没有", "Is the tool installed")),
      state: descriptor.installed ? "pass" : "fail",
      detail: descriptor.installed
        ? `${descriptor.name}${descriptor.version === null ? localized(loc("（版本未知：没有静态版本来源，A10 补）", " (version unknown: no static version source, A10 will fill it in)")) : ` ${descriptor.version}`}`
        : (descriptor.unavailable_reason ?? localized(loc("没探测到", "Not detected"))),
      next_step: descriptor.installed ? null : localized(loc("在执行器页安装，或手选已有路径", "Install it on the Executors page, or pick an existing path by hand")),
    });
    const caps = await this.instanceCapabilities(instance.id);
    if (instance.slot !== null) {
      const slot = caps.slots.find((s) => s.id === instance.slot);
      checks.push({
        id: "slot", label: localized(loc("槽位", "Slot")),
        state: slot === undefined ? (caps.slots.length > 0 ? "fail" : "unknown") : slot.usable ? "pass" : "fail",
        detail: slot === undefined
          ? caps.slots.length > 0 ? localized(loc(`槽位 ${instance.slot} 不在现有清单里（${caps.slots.map((s) => s.id).join("、")}）`, `Slot ${instance.slot} isn't in the current list (${caps.slots.map((s) => s.id).join(", ")})`)) : localized(loc(`槽位 ${instance.slot}，但这家没有槽位清单可核对`, `Slot ${instance.slot}, but this executor has no slot list to check against`))
          : localized(loc(`${slot.id}（${slot.version ?? localized(loc("版本未知", "version unknown"))}），判据：${slot.basis}${slot.note === null ? "" : `。${slot.note}`}`, `${slot.id} (${slot.version ?? localized(loc("版本未知", "version unknown"))}), basis: ${slot.basis}${slot.note === null ? "" : `. ${slot.note}`}`)),
        next_step: slot !== undefined && slot.usable ? null : localized(loc("在实例配置里换一个能跑的槽位", "Pick a slot that can run, in the instance configuration")),
      });
    }
    const defaultsBad: string[] = [];
    if (instance.defaults.effort !== null && !caps.efforts.includes(instance.defaults.effort)) {
      defaultsBad.push(localized(loc(`默认 effort ${instance.defaults.effort} 不合法（合法：${caps.efforts.join(" / ") || localized(loc("这家不支持", "not supported here"))}）`, `Default effort ${instance.defaults.effort} isn't legal (legal: ${caps.efforts.join(" / ") || localized(loc("这家不支持", "not supported here"))})`)));
    }
    if (instance.defaults.permission_preset !== null && isPermissionPreset(instance.defaults.permission_preset)) {
      // A7：预设按声明判，不拿原生清单误拒；只读落在没权限旗的槽位上照样点名。
      const decl = permissionDeclaration(instance.harness);
      const mapping = decl?.presets[instance.defaults.permission_preset];
      if (mapping?.unsupported != null) {
        defaultsBad.push(localized(loc(`默认权限预设 ${instance.defaults.permission_preset} 这家表达不了：${localized(mapping.unsupported)}`, `This executor can't express the default permission preset ${instance.defaults.permission_preset}: ${localized(mapping.unsupported)}`)));
      } else if (instance.defaults.permission_preset === "read_only" && caps.slots.length > 0 && caps.permission_modes.length === 0) {
        defaultsBad.push(localized(loc(`只读预设在这个槽位上没权限旗可落${caps.permission_note === null ? "" : `：${caps.permission_note}`}`, `The read-only preset has no permission flags to land on in this slot${caps.permission_note === null ? "" : `: ${caps.permission_note}`}`)));
      }
    } else if (instance.defaults.permission_preset !== null && !caps.permission_modes.includes(instance.defaults.permission_preset)) {
      defaultsBad.push(localized(loc(`默认权限 ${instance.defaults.permission_preset} 在这个槽位上用不了${caps.permission_note === null ? "" : `：${caps.permission_note}`}`, `Default permission ${instance.defaults.permission_preset} can't be used on this slot${caps.permission_note === null ? "" : `: ${caps.permission_note}`}`)));
    }
    checks.push({
      id: "defaults", label: localized(loc("实例默认合不合法", "Are the instance defaults legal")),
      state: defaultsBad.length > 0 ? "fail" : "pass",
      detail: defaultsBad.length > 0 ? defaultsBad.join("；") : localized(loc("模型/effort/权限默认值都在这个实例的真实能力内", "The model/effort/permission defaults all sit inside this instance's real capabilities")),
      next_step: defaultsBad.length > 0 ? localized(loc("改掉上面点名的默认值再发消息", "Fix the defaults named above before sending a message")) : null,
    });
    if (support?.blocked_reason != null && !provider.official) {
      checks.push({ id: "provider_blocked", label: localized(loc("供应商注入", "Provider injection")), state: "fail", detail: localized(support.blocked_reason), next_step: localized(loc("换官方订阅，或等这条注入路径验通", "Switch to the official subscription, or wait until this injection path is verified")) });
    } else if (!provider.official && provider.base_url !== null && support?.custom_base_url.state !== "supported") {
      checks.push({ id: "base_url", label: localized(loc("自定义端点", "Custom endpoint")), state: "fail", detail: localized(support?.custom_base_url.note ?? loc("自定义 Base URL 还没验通，运行时会被明确拒绝，不会悄悄打官方端点。", "A custom Base URL isn't verified yet; runs get refused plainly rather than quietly hitting the official endpoint.")), next_step: localized(loc("去掉 Base URL 用官方端点，或换一家支持的", "Drop the Base URL and use the official endpoint, or switch to an executor that supports it")) });
    }
    if (!provider.official && support?.managed_config.relative_path != null && instance.home_path !== null) {
      const plan = this.deps.providers.managedConfigPlan(instance.id);
      const drift = plan.files.find((f) => f.drift === "external_change" || f.drift === "missing");
      checks.push({
        id: "managed_config", label: localized(loc("受管配置", "Managed configuration")),
        state: drift !== undefined ? "fail" : plan.files.some((f) => f.drift === "never_applied") ? "warn" : "pass",
        detail: drift !== undefined
          ? localized(loc(`${drift.relative_path} 被外部改过（或不见了），运行前会停下来让你三选一`, `${drift.relative_path} was changed externally (or went missing); runs stop first and give you three choices`))
          : plan.files.some((f) => f.drift === "never_applied") ? localized(loc("还没应用过，首次运行前会自动生成", "Never applied yet; it generates automatically before the first run")) : localized(loc("和基线一致，没有漂移", "Matches the baseline, no drift")),
        next_step: drift !== undefined ? localized(loc("在实例页的受管配置区三选一", "Make the three-way choice in the instance page's managed configuration section")) : null,
      });
    }
    const takeover = this.deps.takeover?.statusOf({
      harness: instance.harness, descriptor, instanceBound: true, slot: instance.slot,
    }) ?? null;
    if (takeover !== null) {
      // C10：严格模式下没证明原生记忆关闭的家启动闸会拦，本地档先把这事说清，
      // 别让连接测试全绿、发消息才吃闭门羹。
      checks.push({
        id: "memory_takeover", label: localized(loc("记忆接管（C10 启动闸）", "Memory takeover (C10 launch gate)")),
        state: takeover.state === "full" ? "pass" : takeover.mode === "strict" ? "fail" : "warn",
        detail: `${stateLabel(takeover.state)}，${takeover.mode === "strict" ? localized(loc("严格统一", "Strict unified")) : localized(loc("兼容模式", "Compatibility mode"))}。${takeover.summary}`,
        next_step: takeover.state === "full" ? null
          : takeover.next_steps[0] ?? localized(loc("去记忆页看逐项检查，或逐家切兼容（会话会醒目标注）", "See the item-by-item checks on the Memory page, or switch this executor to compatibility (sessions get marked prominently)")),
      });
    }
    checks.push({
      id: "verification", label: localized(loc("验证轴（A1）", "Verification axis (A1)")),
      state: honest.verification.level === "e2e_verified" ? "pass" : "warn",
      detail: localized(loc(`这家整体是「${honest.verification.level}」。本地检查只证明装了、配置合法，不证明能跑通一轮。`, `Overall this executor is “${honest.verification.level}”. Local checks prove only that it's installed and legally configured, not that a turn runs through.`)),
      next_step: null,
    });
    return this.result(instance, "local", checks,
      checks.some((c) => c.state === "fail") ? localized(loc("本地就有问题，先修红的再谈登录和真调用。", "There's already a local problem. Fix the red ones before talking about sign-in and real calls.")) : localized(loc("本地这一档没问题。它不证明能跑——认证和真调用是另外两档。", "The local tier is fine. It doesn't prove anything runs — authentication and the real call are the other two tiers.")));
  }

  private async authTest(instance: ExecutorInstanceView, provider: ProviderView): Promise<ConnectionTestResult> {
    const probe = await this.deps.auth.probe(instance.id);
    const checks: ConnectionTestResult["checks"] = [{
      id: "auth_probe", label: provider.official ? localized(loc("官方登录态", "Official sign-in state")) : localized(loc("凭据在不在", "Is the credential there")),
      state: probe.state === "logged_in" || probe.state === "api_key_set" ? "pass" : probe.state === "unknown" ? "unknown" : "fail",
      detail: localized(loc(`${probe.detail}（判据：${localized({ auth_file: loc("认证文件存在性", "auth file existence"), credential_ref: loc("凭据库引用", "credential vault reference"), probe_command: loc("官方探测命令", "official probe command"), unavailable: loc("没法判", "no way to judge") }[probe.basis])}，不花钱）`, `${probe.detail} (basis: ${localized({ auth_file: loc("认证文件存在性", "auth file existence"), credential_ref: loc("凭据库引用", "credential vault reference"), probe_command: loc("官方探测命令", "official probe command"), unavailable: loc("没法判", "no way to judge") }[probe.basis])}, costs nothing)`)),
      next_step: probe.next_step,
    }];
    if (provider.official) {
      const methods = authMethodsFor(instance.harness, currentLocale());
      checks.push({
        id: "flow_evidence", label: localized(loc("登录流程本身验过没有", "Has the sign-in flow itself been verified")),
        state: "warn",
        detail: methods.length === 0 ? localized(loc("这家没有登记的官方登录方式。", "This executor has no registered official sign-in method."))
          : methods.map((m) => localized(loc(`${m.label}：命令${localized(m.command_evidence === "probed" ? loc("探针见过", "seen by the probe") : loc("来自官方文档", "from the official docs"))}，整个流程${localized(m.flow_evidence === "pending_real_call" ? loc("还没用真账号跑通过", "hasn't run through with a real account yet") : loc("已验", "verified"))}`, `${m.label}: command ${localized(m.command_evidence === "probed" ? loc("探针见过", "seen by the probe") : loc("来自官方文档", "from the official docs"))}, and the whole flow ${localized(m.flow_evidence === "pending_real_call" ? loc("还没用真账号跑通过", "hasn't run through with a real account yet") : loc("已验", "verified"))}`))).join("；"),
        next_step: localized(loc("真登录要青柠指定账号；没账号的家停在阻塞，不拿假登录态充数", "A real sign-in needs an account designated for it; executors without one stay blocked rather than padding the numbers with a fake sign-in state")),
      });
    }
    return this.result(instance, "auth", checks,
      probe.state === "logged_in" || probe.state === "api_key_set"
        ? localized(loc("认证这一档过了，但它只证明钥匙/登录态在，上游认不认要真调用。", "The authentication tier passed, but it proves only that the key or sign-in state exists. Whether the upstream accepts it takes a real call."))
        : localized(loc("认证这一档没过，下一步在每条检查下面。", "The authentication tier didn't pass; next steps sit under each check.")));
  }

  private async realCallTest(
    instance: ExecutorInstanceView,
    provider: ProviderView,
    options: { confirm_real_call?: boolean; model?: string },
  ): Promise<ConnectionTestResult> {
    const model = options.model ?? effectiveModel(instance, provider);
    if (options.model !== undefined) assertModelShape(options.model);
    const costNote =
      localized(loc(`这会真发一次最小调用（让模型只回一个词），花一小笔${localized(provider.official ? loc("订阅额度", "subscription quota") : loc(`「${provider.name}」的额度`, `“${provider.name}” quota`))}，`, `This really sends one minimal call (the model replies with a single word) and spends a little ${localized(provider.official ? loc("订阅额度", "subscription quota") : loc(`「${provider.name}」的额度`, `“${provider.name}” quota`))}, `)) +
      localized(loc(`走正式会话和预算闸，结果记进全局账本${model === null ? "" : localized(loc(`，模型 ${model}`, `, model ${model}`))}。工具自己的系统提示也算输入，所以输入 token 可能比想象的多。`, `through a formal session and the budget gate, with the result recorded in the global ledger${model === null ? "" : localized(loc(`，模型 ${model}`, `, model ${model}`))}. The tool's own system prompt counts as input, so input tokens may run higher than you'd expect.`));
    if (options.confirm_real_call !== true) {
      return this.result(instance, "real_call", [], localized(loc("还没跑。真实调用要你显式确认，界面不许把这一步画成测过了。", "Not run yet. A real call needs your explicit confirmation, and the interface mustn't draw this step as tested.")), {
        verdict: "needs_confirmation", cost_note: costNote,
      });
    }
    if (!instance.enabled) {
      return this.result(instance, "real_call",
        [{ id: "enabled", label: localized(loc("实例启用", "Instance enabled")), state: "fail", detail: localized(loc("实例被禁用了", "The instance is disabled")), next_step: localized(loc("先启用它", "Enable it first")) }],
        localized(loc("实例禁用着，没真跑。", "The instance is disabled, so nothing really ran.")), { verdict: "blocked", cost_note: costNote });
    }
    const started = Date.now();
    let sessionId: string | null = null;
    try {
      const session = await this.deps.runtime.createSession(
        {
          harness: instance.harness,
          title: localized(loc(`连接测试 · ${instance.name}`, `Connection test · ${instance.name}`)),
          model,
          effort: instance.defaults.effort,
          permission_mode: instance.defaults.permission_preset,
          confirm_full_access: true, // 主人显式触发的真调用 + 主人设的实例默认
          harness_slot: instance.slot,
          harness_profile: instance.profile,
        },
        { allowNotConfigured: true },
      );
      sessionId = session.id;
      this.deps.providers.bindSession(session.id, instance.id);
      const posted = await this.deps.runtime.postMessage(session.id, localized(loc("只回复两个字：通了", "Reply with one word: works")));
      const deadline = Date.now() + 180_000;
      let completed: { status?: string; error?: { message?: string; hint?: string | null } | null } | null = null;
      let reply = "";
      let afterSeq = 0;
      let usage: { input_tokens: number | null; output_tokens: number | null; total_tokens: number | null } | null = null;
      while (Date.now() < deadline) {
        for (;;) {
          const page = this.deps.runtime.eventsPage(afterSeq, 1000, session.id);
          for (const event of page.events) {
            afterSeq = Math.max(afterSeq, event.seq);
            const data = event.data as Record<string, unknown>;
            if (event.type === "item.text.delta" && typeof data["delta"] === "string") reply += data["delta"];
            if (event.type === "usage") {
              const u = (data["usage"] ?? data) as Record<string, unknown>;
              usage = {
                input_tokens: typeof u["input_tokens"] === "number" ? u["input_tokens"] : null,
                output_tokens: typeof u["output_tokens"] === "number" ? u["output_tokens"] : null,
                total_tokens: typeof u["total_tokens"] === "number" ? u["total_tokens"] : null,
              };
            }
            if (event.type === "turn.completed") completed = data as { status?: string; error?: { message?: string; hint?: string | null } | null };
          }
          if (!page.has_more || page.events.length === 0 || completed !== null) break;
        }
        if (completed !== null) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      const elapsed = Date.now() - started;
      if (completed === null) {
        return this.result(instance, "real_call",
          [{ id: "real_call", label: localized(loc("真实调用", "Real call")), state: "unknown", detail: localized(loc(`等了 ${Math.round(elapsed / 1000)} 秒轮次还没结束。会话留着，去会话里看它到底卡在哪。`, `Waited ${Math.round(elapsed / 1000)} seconds and the turn still hasn't ended. The session stays; look in it to see where it's stuck.`)), next_step: localized(loc("打开连接测试会话", "Open the connection test session")) }],
          localized(loc("真跑了，但没等到结果——不算通过。", "It really ran, but no result arrived — that doesn't count as passing.")), {
            verdict: "warn", cost_note: costNote,
            real_call: { session_id: session.id, turn_id: posted.turn_id, budget_receipt_id: posted.budget_receipt_id, model_requested: model, reply_excerpt: reply.slice(0, 200) || null, usage, elapsed_ms: elapsed },
          });
      }
      const ok = completed.status === "succeeded";
      return this.result(instance, "real_call", [{
        id: "real_call", label: localized(loc("真实调用", "Real call")),
        state: ok && reply.trim() !== "" ? "pass" : "fail",
        detail: ok
          ? reply.trim() !== "" ? localized(loc(`模型真回了：「${reply.trim().slice(0, 80)}」。用量和收据在下面，账本里查得到。`, `The model really replied: “${reply.trim().slice(0, 80)}”. Usage and the receipt are below, and the ledger has them too.`)) : localized(loc("轮次报成功但一个字都没回——这正是协议不匹配的长相，不算通。", "The turn reported success and replied with nothing at all — that's exactly what a protocol mismatch looks like, so it doesn't count as working."))
          : localized(loc(`轮次失败（${completed.status ?? "?"}）：${completed.error?.message ?? localized(loc("没给原因", "no reason given"))}`, `Turn failed (${completed.status ?? "?"}): ${completed.error?.message ?? localized(loc("没给原因", "no reason given"))}`)),
        next_step: ok && reply.trim() !== "" ? null : (completed.error?.hint ?? localized(loc("看连接测试会话里的原始事件", "Look at the raw events in the connection test session"))),
      }], ok && reply.trim() !== "" ? localized(loc("这一档是真的：模型回了话，账也记了。", "This tier is real: the model replied, and the ledger recorded it.")) : localized(loc("真跑了，没通。原因在下面，不拿本地检查遮。", "It really ran and didn't get through. The reason is below, not hidden behind local checks.")), {
        cost_note: costNote,
        real_call: { session_id: session.id, turn_id: posted.turn_id, budget_receipt_id: posted.budget_receipt_id, model_requested: model, reply_excerpt: reply.trim().slice(0, 200) || null, usage, elapsed_ms: elapsed },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const hint = error instanceof HttpError ? error.hint : null;
      const sent = sessionId !== null && error instanceof Error && this.deps.runtime.eventsPage(0, 5, sessionId).events.some((e) => e.type === "turn.started");
      return this.result(instance, "real_call", [{
        id: "real_call", label: localized(loc("真实调用", "Real call")), state: "fail",
        detail: sessionId === null
          ? localized(loc(`会话都没建起来：${message}`, `The session never even got created: ${message}`))
          : sent
            ? localized(loc(`消息已发出，但轮询/收尾阶段出错（可能已产生调用和额度消耗）：${message}`, `The message was sent, but polling or finalization failed (a call and quota spend may have occurred): ${message}`))
            : localized(loc(`发送前就被拦了（预算闸/漂移闸/登录闸都在这一层）：${message}`, `Stopped before sending (the budget gate, drift gate, and sign-in gate all live at this layer): ${message}`)),
        next_step: hint,
      }], sent
        ? localized(loc("消息可能已经发出，请打开连接测试会话确认结果和账本。", "The message may already have been sent; open the connection test session to check the result and ledger."))
        : localized(loc("真调用没发出去，额度没花。拦它的原因在下面。", "The real call never went out and no quota got spent. What stopped it is below.")), {
        verdict: sent ? "warn" : "blocked", cost_note: costNote,
      });
    }
  }

  /* -------------------------------------------------------- 原生资产 */

  /**
   * 盘点实例 home 里的原生积累。只看名字、个数、大小：配置文件里常有
   * 令牌，MCP 只数段数不读值。home 不存在（隔离不了的家）就明说，
   * 不去扫用户真实目录凑数。
   */
  nativeAssets(instanceId: string, workspace: string | null = null): NativeAssetsView {
    const instance = this.deps.providers.getInstance(instanceId);
    const support = HARNESS_NATIVE_SUPPORT[instance.harness];
    const home = instance.home_path;
    const groups: NativeAssetsView["groups"] = (support?.assets ?? []).map((spec) => {
      if (home === null) {
        return { kind: spec.kind, label: localized(spec.label), relative_paths: spec.relative_paths, importable: spec.importable, note: localized(spec.note), entries: [], count: null, state: "no_home" as const };
      }
      const entries: NativeAssetsView["groups"][number]["entries"] = [];
      let count: number | null = null;
      for (const rel of spec.relative_paths) {
        const full = join(home, rel);
        const stat = safeLstat(full);
        if (stat === null) continue;
        if (spec.form === "directory" && stat.isDirectory()) {
          let names: string[] = [];
          try {
            names = readdirSync(full).sort();
          } catch {
            continue;
          }
          for (const name of names) {
            if (name.startsWith(".")) continue;
            const child = safeLstat(join(full, name));
            if (child === null || child.isSymbolicLink()) continue;
            entries.push({ name, kind: child.isDirectory() ? "directory" : "file", bytes: child.isFile() ? child.size : null });
          }
        } else if (stat.isFile()) {
          entries.push({ name: rel, kind: "file", bytes: stat.size });
          if (spec.kind === "mcp") count = (count ?? 0) + countMcpServers(full);
        }
      }
      if (spec.form === "directory") count = entries.length;
      return {
        kind: spec.kind, label: localized(spec.label), relative_paths: spec.relative_paths,
        importable: spec.importable, note: localized(spec.note), entries, count,
        state: entries.length > 0 ? ("present" as const) : ("empty" as const),
      };
    });
    const ruleFiles: NativeAssetsView["rules"]["files"] = [];
    for (const name of support?.rule_files ?? []) {
      if (home !== null) {
        const path = join(home, name);
        const stat = safeLstat(path);
        ruleFiles.push({ name, location: "instance_home", path, exists: stat?.isFile() === true, bytes: stat?.isFile() ? stat.size : null });
      }
      if (workspace !== null) {
        const path = join(workspace, name);
        const stat = safeLstat(path);
        ruleFiles.push({ name, location: "workspace", path, exists: stat?.isFile() === true, bytes: stat?.isFile() ? stat.size : null });
      }
    }
    return {
      instance_id: instanceId,
      harness: instance.harness,
      home_path: home,
      isolation_note: localized(support?.isolation_note ?? loc("这家还没登记原生资产路径，盘点为空不代表你没积累。", "Native asset paths aren't registered for this executor yet; an empty inventory doesn't mean you have nothing built up.")),
      groups,
      rules: { note: localized(support?.rules_note ?? loc("规则加载行为未登记。", "Rules loading behavior isn't registered.")), files: ruleFiles },
    };
  }

  /**
   * 导入预览：用户显式给原生目录，服务端只看声明表里 importable 的那些
   * 路径，逐项列出。凭据、配置、原生记忆、符号链接、超大文件一律进
   * skipped 并写清原因——预览的意义就是让用户在搬之前看见不搬什么。
   */
  planNativeImport(instanceId: string, sourcePath: string): NativeImportPlan {
    const instance = this.deps.providers.getInstance(instanceId);
    const support = HARNESS_NATIVE_SUPPORT[instance.harness];
    if (instance.home_path === null) {
      throw new HttpError(ERROR_CODES.CONFIG_INVALID, loc("这个实例没有受管 home，没地方导入", "This instance has no managed home, so there's nowhere to import into"), support?.isolation_note ?? null);
    }
    if (instance.home.mode === "external") {
      throw new HttpError(ERROR_CODES.CONFIG_INVALID, loc("这个实例已经直接引用原生目录了", "This instance already references the native directory directly"), loc("引用原目录时积累本来就在，导入只会把文件搬到它自己身上", "When the original directory is referenced, the accumulation is already there; importing would only move files onto themselves"));
    }
    const source = resolve(sourcePath);
    const stat = safeLstat(source);
    if (stat === null || !stat.isDirectory()) {
      throw new HttpError(ERROR_CODES.CONFIG_INVALID, loc(`源目录不存在或不是目录：${source}`, `The source directory doesn't exist or isn't a directory: ${source}`), loc("给原生工具的家目录，比如 ~/.minimax 或 ~/.claude（写绝对路径）", "Give the native tool's home directory, like ~/.minimax or ~/.claude (as an absolute path)"));
    }
    if (source === resolve(instance.home_path)) {
      throw new HttpError(ERROR_CODES.CONFIG_INVALID, loc("源目录就是实例自己的 home", "The source directory is the instance's own home"), null);
    }
    const items: NativeImportPlan["items"] = [];
    const skipped: NativeImportPlan["skipped"] = [];
    for (const spec of support?.assets ?? []) {
      for (const rel of spec.relative_paths) {
        const full = join(source, rel);
        const found = safeLstat(full);
        if (found === null) continue;
        if (!spec.importable) {
          skipped.push({ relative_path: rel, reason: localized(spec.note ?? loc(`${spec.label["zh-CN"]}不走导入`, `${spec.label.en} don't go through importing`)) });
          continue;
        }
        if (spec.form === "directory" && found.isDirectory()) {
          let names: string[];
          try {
            names = readdirSync(full).sort();
          } catch {
            skipped.push({ relative_path: rel, reason: localized(loc("目录读取失败（无权限或已变化），不搬", "Failed to read directory (permission denied or changed); skipped")) });
            continue;
          }
          for (const name of names) {
            if (name.startsWith(".")) continue;
            const itemRel = `${rel}/${name}`;
            if (SECRET_FILE_NAMES.has(name)) {
              skipped.push({ relative_path: itemRel, reason: localized(loc("凭据或配置文件，不走导入", "Credential or configuration file; skipped")) });
              continue;
            }
            const measured = measureTree(join(full, name));
            if (measured === null) {
              skipped.push({ relative_path: itemRel, reason: localized(loc("符号链接或读不了，不搬（链接可能指向目录外）", "A symlink, or unreadable — not moved (links can point outside the directory)")) });
              continue;
            }
            if (measured.oversized > 0) {
              skipped.push({ relative_path: itemRel, reason: localized(loc(`里面有 ${measured.oversized} 个超过 5MB 的文件，整项不搬，免得搬一半`, `It contains ${measured.oversized} files over 5MB, so the whole item stays rather than moving half of it`)) });
              continue;
            }
            items.push({
              relative_path: itemRel, kind: spec.kind, label: localized(spec.label),
              form: measured.isDirectory ? "directory" : "file",
              files: measured.files, bytes: measured.bytes,
              conflicts_with_existing: existsSync(join(instance.home_path, rel, name)),
              contains_executables: measured.executables,
            });
          }
        } else if (spec.form === "file" && found.isFile()) {
          const baseName = rel.split("/").pop() ?? rel;
          if (SECRET_FILE_NAMES.has(baseName)) {
            skipped.push({ relative_path: rel, reason: localized(loc("凭据或配置文件，不走导入", "Credential or configuration file; skipped")) });
            continue;
          }
          const measured = measureTree(full);
          if (measured === null) {
            skipped.push({ relative_path: rel, reason: localized(loc("符号链接或读不了，不搬（链接可能指向目录外）", "A symlink, or unreadable — not moved (links can point outside the directory)")) });
            continue;
          }
          if (measured.oversized > 0) {
            skipped.push({ relative_path: rel, reason: localized(loc("文件超过 5MB，不搬", "File exceeds 5MB; skipped")) });
            continue;
          }
          items.push({
            relative_path: rel, kind: spec.kind, label: localized(spec.label),
            form: "file", files: 1, bytes: measured.bytes,
            conflicts_with_existing: existsSync(join(instance.home_path, rel)),
            contains_executables: measured.executables,
          });
        }
      }
    }
    for (const name of support?.rule_files ?? []) {
      const full = join(source, name);
      const found = safeLstat(full);
      if (found?.isFile() !== true) continue;
      items.push({
        relative_path: name, kind: "rules", label: localized(loc("原生规则", "Native rules")), form: "file",
        files: 1, bytes: found.size,
        conflicts_with_existing: existsSync(join(instance.home_path, name)),
        contains_executables: false,
      });
    }
    const total = items.reduce((sum, item) => sum + item.bytes, 0);
    const warnings = [
      localized(loc("导入是复制，不是共享：之后原生目录里的改动不会自动同步过来。想一直共用就把实例改成「引用已有的原生目录」，代价是原生记忆和漂移也一起进来。", "Importing copies; it doesn't share. Later changes in the native directory won't sync over by themselves. To share permanently, switch the instance to referencing the existing native directory — at the cost of native memory and drift coming along too.")),
      ...(items.some((i) => i.contains_executables) ? [localized(loc("有几项含可执行文件或脚本（skills/插件常见）。它们会在工具运行时被执行，逐项看清再勾。", "Some items contain executables or scripts (common in skills and plugins). They'll run when the tool runs, so look through them item by item before ticking."))] : []),
      ...(total > MAX_IMPORT_TOTAL_BYTES ? [localized(loc(`全部加起来 ${(total / 1024 / 1024).toFixed(1)}MB，超过单次导入上限，确认时要少勾一些。`, `Together that's ${(total / 1024 / 1024).toFixed(1)}MB, over the single-import limit. Tick fewer items when you confirm.`))] : []),
    ];
    const plan: NativeImportPlan = {
      id: randomUUID(), instance_id: instanceId, source_path: source, items, skipped, warnings,
      created_at: this.now(),
      expires_at: new Date(Date.parse(this.now()) + 30 * 60_000).toISOString(),
    };
    const nowMs = Date.parse(this.now());
    for (const [id, entry] of this.importPlans) {
      if (Date.parse(entry.plan.expires_at) < nowMs) this.importPlans.delete(id);
    }
    this.importPlans.set(plan.id, { plan, home: instance.home_path });
    return plan;
  }

  confirmNativeImport(planId: string, relativePaths: string[], overwrite: boolean): NativeImportResult {
    const stored = this.importPlans.get(planId);
    if (stored === undefined || Date.parse(stored.plan.expires_at) < Date.parse(this.now())) {
      this.importPlans.delete(planId);
      throw new HttpError(ERROR_CODES.CONFIG_INVALID, loc("导入预览不存在或过期了", "The import preview doesn't exist or has expired"), loc("重新预览一次，确认搬的必须是你刚看过的那份清单", "Preview again, and confirm that what moves is the list you just looked at"));
    }
    const { plan, home } = stored;
    const wanted = new Set(relativePaths);
    const chosen = plan.items.filter((item) => wanted.has(item.relative_path));
    const unknown = relativePaths.filter((rel) => !plan.items.some((item) => item.relative_path === rel));
    if (unknown.length > 0) {
      throw new HttpError(ERROR_CODES.CONFIG_INVALID, loc(`清单里没有这些项：${unknown.join("、")}`, `These items aren't in the list: ${unknown.join("、")}`), loc("只能搬预览列出来的，路径不能自己拼", "Only what the preview listed can move; paths can't be assembled by hand"));
    }
    const total = chosen.reduce((sum, item) => sum + item.bytes, 0);
    if (total > MAX_IMPORT_TOTAL_BYTES) {
      throw new HttpError(ERROR_CODES.CONFIG_INVALID, loc("这次选的太大了", "This selection is too large"), loc(`单次上限 ${MAX_IMPORT_TOTAL_BYTES / 1024 / 1024}MB，分几次导入`, `The cap is ${MAX_IMPORT_TOTAL_BYTES / 1024 / 1024}MB per import, so split it into a few`));
    }
    const imported: string[] = [];
    const skipped: NativeImportResult["skipped"] = [];
    for (const item of chosen) {
      const from = join(plan.source_path, ...item.relative_path.split("/"));
      const to = join(home, ...item.relative_path.split("/"));
      // 计划是服务端生成的，但落盘前再查一次包含关系，防计划被篡改或路径拼接出界。
      if (!inside(plan.source_path, from) || !inside(home, to)) {
        skipped.push({ relative_path: item.relative_path, reason: localized(loc("路径越界，拒绝", "Path escapes the directory; refused")) });
        continue;
      }
      if (existsSync(to) && !overwrite) {
        skipped.push({ relative_path: item.relative_path, reason: localized(loc("实例里已经有了，没勾覆盖就不动它", "Already in the instance, and without overwrite ticked it stays untouched")) });
        continue;
      }
      try {
        copyTree(from, to);
        imported.push(item.relative_path);
      } catch (error) {
        skipped.push({ relative_path: item.relative_path, reason: localized(loc(`复制失败：${error instanceof Error ? error.message : String(error)}`, `Copy failed: ${error instanceof Error ? error.message : String(error)}`)) });
      }
    }
    this.importPlans.delete(planId);
    return {
      imported, skipped,
      notes: [
        localized(loc(`搬了 ${imported.length} 项到 ${home}。凭据、配置文件和原生记忆没动。`, `Moved ${imported.length} items to ${home}. Credentials, configuration files, and native memory weren't touched.`)),
        localized(loc("工具下次运行时才会读这些积累；已经开着的原生会话不会中途加载新 skills。", "The tool reads these the next time it runs; native sessions already open won't load new skills mid-flight.")),
      ],
    };
  }

  /* -------------------------------------------------------- 全局默认 */

  globalDefaults(): GlobalDefaults {
    const rows = this.deps.store.db.prepare("SELECT key, value_json FROM settings_defaults").all() as unknown as { key: string; value_json: string }[];
    const map = new Map(rows.map((row) => [row.key, JSON.parse(row.value_json) as unknown]));
    const defaultInstance = map.get("default_instance_id");
    // 默认实例被删了就当没设，不让新建会话预选一个幽灵。
    const alive = typeof defaultInstance === "string"
      && this.deps.providers.listInstances().some((i) => i.id === defaultInstance);
    const keep = map.get("config_history_keep");
    return {
      default_instance_id: alive ? (defaultInstance as string) : null,
      config_history_keep: typeof keep === "number" && keep >= 1 && keep <= 200 ? Math.trunc(keep) : 30,
      config_history_in_backup: map.get("config_history_in_backup") !== false,
    };
  }

  patchGlobalDefaults(patch: { [K in keyof GlobalDefaults]?: GlobalDefaults[K] | undefined }): GlobalDefaults {
    if (patch.default_instance_id != null) {
      const instance = this.deps.providers.getInstance(patch.default_instance_id);
      if (!instance.enabled) {
        throw new HttpError(ERROR_CODES.CONFIG_INVALID, loc(`实例「${instance.name}」禁用着，不能当默认`, `Instance “${instance.name}” is disabled and can't be the default`), loc("先启用它，或选别的", "Enable it first, or pick another"));
      }
    }
    const upsert = this.deps.store.db.prepare(
      "INSERT INTO settings_defaults (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
    );
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) upsert.run(key, JSON.stringify(value), this.now());
    }
    return this.globalDefaults();
  }

  /* ------------------------------------------------------ 成员引用实例 */

  /**
   * 成员绑实例 = 绑成员 + 绑成员的会话。会话才是真跑的东西，只记成员
   * 那一行的话，供应商和凭据永远传不到子进程——那种「绑了个寂寞」正是
   * 这一包要消灭的。
   */
  bindMemberInstance(memberId: string, instanceId: string): MemberInstanceBinding {
    const member = this.deps.store.db
      .prepare("SELECT id, team_id, harness_id, session_id FROM team_members WHERE id = ?")
      .get(memberId) as { id: string; team_id: string; harness_id: string; session_id: string | null } | undefined;
    if (member === undefined) {
      throw new HttpError(ERROR_CODES.TEAM_MEMBER_NOT_FOUND, loc(`成员不存在：${memberId}`, `Member doesn't exist: ${memberId}`), null);
    }
    const instance = this.deps.providers.getInstance(instanceId);
    if (instance.harness !== member.harness_id) {
      throw new HttpError(
        ERROR_CODES.CONFIG_INVALID,
        loc(`成员是 ${member.harness_id}，实例「${instance.name}」是 ${instance.harness}，绑不上`, `The member is ${member.harness_id} and instance “${instance.name}” is ${instance.harness}, so they can't bind`),
        loc("给成员选同一家的实例，或者新建成员时就选对执行器", "Pick an instance from the same executor for the member, or choose the right executor when creating the member"),
      );
    }
    const notes: string[] = [];
    let sessionBound = false;
    if (member.session_id !== null) {
      this.deps.providers.bindSession(member.session_id, instanceId);
      sessionBound = true;
      notes.push(localized(loc("成员会话已经绑到这个实例，下一轮就用它的供应商、凭据和受管 home。", "The member session is bound to this instance, and the next turn uses its provider, credentials, and managed home.")));
    } else {
      notes.push(localized(loc("这个成员还没有会话；绑定记下了，会话建起来时要再绑一次才会生效。", "This member has no session yet. The binding is recorded, and it'll need binding again once the session exists before it takes effect.")));
    }
    this.deps.store.db.prepare(
      "INSERT INTO member_instance_bindings (member_id, instance_id, bound_at) VALUES (?, ?, ?) ON CONFLICT(member_id) DO UPDATE SET instance_id = excluded.instance_id, bound_at = excluded.bound_at",
    ).run(memberId, instanceId, this.now());
    return { member_id: memberId, team_id: member.team_id, session_id: member.session_id, instance_id: instanceId, session_bound: sessionBound, notes };
  }

  memberInstance(memberId: string): MemberInstanceBinding {
    const member = this.deps.store.db
      .prepare("SELECT id, team_id, session_id FROM team_members WHERE id = ?")
      .get(memberId) as { id: string; team_id: string; session_id: string | null } | undefined;
    if (member === undefined) throw new HttpError(ERROR_CODES.TEAM_MEMBER_NOT_FOUND, loc(`成员不存在：${memberId}`, `Member doesn't exist: ${memberId}`), null);
    const row = this.deps.store.db.prepare("SELECT instance_id FROM member_instance_bindings WHERE member_id = ?").get(memberId) as { instance_id: string } | undefined;
    const sessionInstance = member.session_id === null ? null : this.deps.providers.instanceForSession(member.session_id);
    return {
      member_id: memberId, team_id: member.team_id, session_id: member.session_id,
      instance_id: row?.instance_id ?? sessionInstance,
      session_bound: sessionInstance !== null,
      notes: row !== undefined && sessionInstance !== row.instance_id ? [localized(loc("成员记录和会话绑定对不上，以会话为准（会话才是真跑的）。重新绑一次能对齐。", "The member record and the session binding disagree, so the session wins (the session is what really runs). Binding again lines them up."))] : [],
    };
  }

  unbindMemberInstance(memberId: string): MemberInstanceBinding {
    const current = this.memberInstance(memberId);
    this.deps.store.db.prepare("DELETE FROM member_instance_bindings WHERE member_id = ?").run(memberId);
    if (current.session_id !== null) this.deps.providers.unbindSession(current.session_id);
    return { ...current, instance_id: null, session_bound: false, notes: [localized(loc("解绑了。下一轮回到适配器的全局目录和默认配置。", "Unbound. The next turn returns to the adapter's global directory and default configuration."))] };
  }

  /* -------------------------------------------------------- 原生终端 */

  terminalCommand(instanceId: string): TerminalCommandView {
    const instance = this.deps.providers.getInstance(instanceId);
    const provider = this.deps.providers.getProvider(instance.provider_id);
    const env: { name: string; value: string }[] = [];
    const homeKey = HOME_ENV[instance.harness];
    if (homeKey !== undefined && instance.home_path !== null) env.push({ name: homeKey, value: instance.home_path });
    for (const [name, value] of Object.entries(instance.declared_env)) env.push({ name, value });
    if (!provider.official && provider.base_url !== null && (instance.harness === "claude-code" || instance.harness === "cc-haha")) {
      env.push({ name: "ANTHROPIC_BASE_URL", value: provider.base_url });
    }
    const cli = CLI_NAME[instance.harness] ?? null;
    const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;
    const notes = [
      localized(loc("命令里没有密钥：Key 只在轮次子进程里出现，终端里想用 API Key 请自己临时设，别写进 shell 历史之外的文件。", "The command holds no key: keys appear only inside turn child processes. If you want an API key in the terminal, set it temporarily yourself, and don't write it into files beyond shell history.")),
      localized(loc("NexusCore 现在还不能替你拉起系统终端（桌面壳那边的事），这里给的是带正确 env 的命令，复制过去就能用，不用手拼环境变量。", "NexusCore can't launch a system terminal for you yet (that's the desktop shell's job). This gives you the command with the right env, ready to copy — no hand-assembling environment variables.")),
    ];
    if (cli === null) {
      notes.push(instance.harness === "cc-haha"
        ? localized(loc("cc-haha 的 CLI 在桌面包的 sidecar 里，路径随安装方式变，这里不编一条可能跑不了的命令；env 是真的，配上你自己的 sidecar 路径即可。", "cc-haha's CLI lives in the desktop package's sidecar, and the path varies by install, so no command that might not run gets invented here. The env is real; pair it with your own sidecar path."))
        : localized(loc("这家的启动形态是槽位里的 node 入口，不是 PATH 上的命令，这里只给 env。", "This executor starts from a node entry inside a slot, not a command on PATH, so this gives env only.")));
    }
    if (instance.home_path === null) notes.push(localized(loc("这个实例没有受管 home，终端里看到的是工具自己的全局目录。", "This instance has no managed home, so the terminal sees the tool's own global directory.")));
    return {
      instance_id: instanceId,
      harness: instance.harness,
      command: cli === null ? null : `${env.map((e) => `${e.name}=${quote(e.value)}`).join(" ")}${env.length > 0 ? " " : ""}${cli}`,
      env,
      notes,
    };
  }
}

/* ------------------------------------------------------------------ 工具 */

function safeLstat(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

function inside(root: string, path: string): boolean {
  const rootAbs = resolve(root);
  const pathAbs = resolve(path);
  const rel = relative(rootAbs, pathAbs);
  if (rel === "" || rel.startsWith(`..${sep}`) || rel === ".." || isAbsolute(rel)) return false;
  // 若目标或其已有祖先是符号链接，解析真实路径后再判一次，防写入/读取逃出目录。
  try {
    const rootReal = existsSync(rootAbs) ? realpathSync(rootAbs) : rootAbs;
    let probe = pathAbs;
    while (!existsSync(probe) && probe !== dirname(probe)) probe = dirname(probe);
    if (existsSync(probe)) {
      const probeReal = realpathSync(probe);
      const realRel = relative(rootReal, probeReal);
      if (realRel.startsWith(`..${sep}`) || realRel === ".." || isAbsolute(realRel)) return false;
    }
  } catch {
    return false;
  }
  return true;
}

/** MCP 只数个数：JSON 数 mcpServers 的键，TOML 数 [mcp_servers.x] 段。值不读进结果。 */
function countMcpServers(path: string): number {
  try {
    const text = readFileSync(path, "utf8");
    if (path.endsWith(".toml")) {
      return new Set([...text.matchAll(/^\s*\[mcp_servers\.([^\].]+)\]/gm)].map((m) => m[1])).size;
    }
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const servers = parsed["mcpServers"];
    return servers !== null && typeof servers === "object" ? Object.keys(servers as object).length : 0;
  } catch {
    return 0;
  }
}

function measureTree(path: string): { files: number; bytes: number; oversized: number; executables: boolean; isDirectory: boolean } | null {
  const stat = safeLstat(path);
  if (stat === null || stat.isSymbolicLink()) return null;
  if (stat.isFile()) {
    return {
      files: 1, bytes: stat.size,
      oversized: stat.size > MAX_IMPORT_FILE_BYTES ? 1 : 0,
      executables: (stat.mode & 0o111) !== 0, isDirectory: false,
    };
  }
  if (!stat.isDirectory()) return null;
  let files = 0, bytes = 0, oversized = 0, executables = false;
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (SECRET_FILE_NAMES.has(name)) continue;
      const full = join(dir, name);
      const child = safeLstat(full);
      if (child === null || child.isSymbolicLink()) continue;
      if (child.isDirectory()) walk(full);
      else if (child.isFile()) {
        files += 1; bytes += child.size;
        if (child.size > MAX_IMPORT_FILE_BYTES) oversized += 1;
        if ((child.mode & 0o111) !== 0 || /\.(sh|ps1|bat|cmd|exe|py|js|mjs)$/i.test(name)) executables = true;
      }
    }
  };
  walk(path);
  return { files, bytes, oversized, executables, isDirectory: true };
}

function copyTree(from: string, to: string): void {
  const stat = lstatSync(from);
  if (stat.isSymbolicLink()) throw new Error(localized(loc("符号链接不复制", "Symlinks aren't copied")));
  if (stat.isFile()) {
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
    chmodSync(to, stat.mode & 0o777);
    return;
  }
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    // 树里藏着的凭据/配置同样不搬，预览的计数也没算它们。
    if (SECRET_FILE_NAMES.has(name)) continue;
    const child = safeLstat(join(from, name));
    if (child === null || child.isSymbolicLink()) continue;
    copyTree(join(from, name), join(to, name));
  }
}
