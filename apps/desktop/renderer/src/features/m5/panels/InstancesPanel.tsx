import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  ExecutorInstanceView,
  HarnessDescriptor,
  HarnessModelSupport,
  HarnessProviderSupport,
  InstanceCapabilities,
  ModelCatalogView,
  ProviderView,
  QuotaPoolView,
  SubscriptionAccountView,
} from "@nexuscore/contracts";
import { installAxisLabel, verificationAxisLabel } from "../../../lib/honestState.js";
import { PermissionOptions, confirmFullAccess, presetNote, usePermissionPresets } from "../../../lib/permissionPresets.js";
import { a5Api } from "../a5Api.js";
import { credentialLabel, dirtyFields, impactSummary, instanceSubtitle, isDangerousPermission, permissionNote } from "../a5Logic.js";
import { CredentialField, ModelPicker, UnsavedBar } from "../a5Ui.js";
import { m5ErrorMessage } from "../api.js";
import type { M5ToastFn } from "../strings.js";
import { EmptyHint, ErrorLine, Notice, type UiNotice } from "../ui.js";
import { ConnectionTestSection, EffectiveConfigSection, LoginSection, ManagedConfigSection, NativeAssetsSection } from "./InstanceSections.js";

/**
 * 执行器实例（A5 的主页面）。设置按实例组织，不按功能散摊：
 * 一张卡看清这家现在什么状态，点进去是它完整的配置面。
 * 七家逐家都有卡——没建实例的家也摆出来并说清它能配什么，
 * 不许用户以为那家不存在。
 */

export interface InstancesPanelProps {
  readonly refreshNonce?: number | undefined;
  readonly onToast?: M5ToastFn | undefined;
  readonly focusId?: string | null | undefined;
  readonly onGoProviders?: (() => void) | undefined;
}

interface Loaded {
  instances: ExecutorInstanceView[];
  providers: ProviderView[];
  harnesses: HarnessDescriptor[];
  providerSupport: readonly HarnessProviderSupport[];
  modelSupport: readonly HarnessModelSupport[];
  accounts: SubscriptionAccountView[];
  pools: QuotaPoolView[];
}

export function InstancesPanel({ refreshNonce = 0, onToast, focusId, onGoProviders }: InstancesPanelProps) {
  const [data, setData] = useState<Loaded | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<UiNotice | null>(null);
  const [nonce, setNonce] = useState(0);

  const reload = useCallback(async () => {
    setError(null);
    try {
      const [instances, providers, harnesses, declared, models, accounts, pools] = await Promise.all([
        a5Api.listInstances(), a5Api.listProviders(), a5Api.listHarnesses(),
        a5Api.providerSupport(), a5Api.modelSupport(), a5Api.listAccounts(), a5Api.listQuotaPools(),
      ]);
      setData({ instances, providers, harnesses, providerSupport: declared.harnesses, modelSupport: models.harnesses, accounts, pools });
      setNonce((v) => v + 1);
    } catch (cause) { setError(m5ErrorMessage(cause)); }
  }, []);
  useEffect(() => { void reload(); }, [reload, refreshNonce]);
  useEffect(() => { if (focusId) { setSelected(focusId); setCreating(null); } }, [focusId]);

  if (data === null) {
    return <section className="m5-panel"><ErrorLine message={error} /><p className="m5-muted" role="status">正在读实例…</p></section>;
  }
  const real = data.harnesses.filter((h) => h.kind !== "simulated");
  const current = data.instances.find((i) => i.id === selected) ?? null;
  const providerOf = (instance: ExecutorInstanceView): ProviderView | undefined => data.providers.find((p) => p.id === instance.provider_id);

  return (
    <section className="m5-panel" aria-label="执行器实例">
      <div className="m5-panel-head">
        <div>
          <h3 className="m5-panel-title">执行器实例</h3>
          <p className="m5-hint">一个实例 = 一家工具 + 槽位 + 供应商 + 自己的目录。同一家可以建多个（比如 Claude Code 挂 MiniMax 一个、挂官方订阅一个），谁都不用回终端配。</p>
        </div>
      </div>
      <Notice notice={notice} onDismiss={() => setNotice(null)} />
      <ErrorLine message={error} />
      <div className="a5-split">
        <div className="a5-list">
          {real.map((harness) => {
            const instances = data.instances.filter((i) => i.harness === harness.id);
            const support = data.providerSupport.find((s) => s.harness === harness.id);
            const models = data.modelSupport.find((s) => s.harness === harness.id);
            return (
              <div key={harness.id} className="a5-group">
                <div className="a5-group-head">
                  <div>
                    <strong>{harness.name}</strong> <code className="m5-code">{harness.id}</code>
                    <div className="m5-muted">{installAxisLabel(harness)} · {verificationAxisLabel(harness)}{harness.version === null ? " · 版本未知" : ` · ${harness.version}`}</div>
                  </div>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setCreating(harness.id); setSelected(null); }}>建实例</button>
                </div>
                {instances.length === 0 && (
                  <p className="m5-hint">
                    还没建实例。{support?.kind === "subscription" ? "这家只走官方登录，建了实例在里面登录和选模型。"
                      : support?.blocked_reason !== null && support?.blocked_reason !== undefined ? support.blocked_reason
                      : "建一个就能挂供应商或官方订阅。"}
                    {models?.accepts_model === false ? " 模型选不了：CLI 没有 --model。" : ""}
                  </p>
                )}
                {instances.map((instance) => {
                  const provider = providerOf(instance);
                  return (
                    <button key={instance.id} type="button"
                      className={`a5-list-item${selected === instance.id ? " is-active" : ""}`}
                      onClick={() => { setSelected(instance.id); setCreating(null); }}>
                      <strong>{instance.name}{instance.enabled ? "" : "（禁用）"}</strong>
                      <span className="m5-muted">{instanceSubtitle(instance, provider, harness)}</span>
                      <span className="m5-badge-row">
                        <span className="m5-badge m5-badge-muted">{instance.defaults.model ?? provider?.default_model ?? "模型未设"}</span>
                        <span className={`m5-badge ${provider?.official ? "m5-badge-muted" : (instance.credential?.set ?? provider?.credential?.set) || provider?.auth_type === "none" ? "m5-badge-ok" : "m5-badge-warn"}`}>
                          {provider?.official ? "登录态见详情" : credentialLabel(instance.credential ?? provider?.credential ?? null, provider?.auth_type)}
                        </span>
                        {instance.origin === "legacy_synthesized" && <span className="m5-badge m5-badge-muted">旧配置合成</span>}
                      </span>
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
        <div className="a5-detail">
          {creating !== null && (
            <CreateInstance harness={creating} data={data} onCancel={() => setCreating(null)} onGoProviders={onGoProviders}
              onDone={async (instance) => { setCreating(null); await reload(); setSelected(instance.id); setNotice({ kind: "success", message: `实例「${instance.name}」建好了。跑一次连接测试看看通到哪一档。` }); onToast?.("success", "实例已创建"); }} />
          )}
          {creating === null && current === null && <EmptyHint text="选左边的实例看它完整的配置，或者给某家建一个。七家都在左边，没建实例的家也写清了它能配什么。" />}
          {creating === null && current !== null && providerOf(current) !== undefined && (
            <InstanceDetail key={current.id} instance={current} provider={providerOf(current)!} data={data} nonce={nonce}
              onChanged={async (message) => { await reload(); if (message) setNotice({ kind: "success", message }); }}
              onDeleted={async () => { setSelected(null); await reload(); setNotice({ kind: "success", message: "实例删了。受管目录还留着，没替你删文件。" }); }}
              onNotice={setNotice} />
          )}
        </div>
      </div>
    </section>
  );
}

function useCapabilities(harness: string, slot: string | null): InstanceCapabilities | null {
  const [caps, setCaps] = useState<InstanceCapabilities | null>(null);
  useEffect(() => {
    let alive = true;
    a5Api.harnessCapabilities(harness, slot).then((next) => { if (alive) setCaps(next); }).catch(() => undefined);
    return () => { alive = false; };
  }, [harness, slot]);
  return caps;
}

function SlotAndDefaults({ harness, caps, catalog, form, set }: {
  readonly harness: string;
  readonly caps: InstanceCapabilities | null;
  readonly catalog: ModelCatalogView | null;
  readonly form: { slot: string; profile: string; model: string | null; effort: string; permission: string };
  readonly set: (patch: Partial<typeof form>) => void;
}) {
  const presetInfo = usePermissionPresets(harness);
  return (
    <>
      {caps !== null && caps.slots.length > 0 && (
        <label className="m5-field m5-field-full"><span className="m5-field-label">槽位</span>
          <select className="m5-select" value={form.slot} data-testid="instance-slot"
            onChange={(e) => set({ slot: e.target.value, permission: "" })}>
            <option value="">不选（适配器挑默认）</option>
            {caps.slots.map((slot) => (
              <option key={slot.id} value={slot.id} disabled={!slot.usable}>
                {slot.id}（{slot.version ?? "版本未知"}）{slot.usable ? slot.permission_modes.length > 0 ? " · 有权限旗" : " · 没权限旗" : " · 跑不了"}
              </option>
            ))}
          </select>
          <span className="m5-hint">槽位从清单选，不用手打。权限选项会按你选的这个槽位收窄——以前只要任一槽位支持就全广告，选错要等发消息才被拒。</span>
        </label>
      )}
      {caps?.profiles_supported === true && (
        <label className="m5-field"><span className="m5-field-label">Profile</span>
          <input className="m5-input" value={form.profile} onChange={(e) => set({ profile: e.target.value })} placeholder="headless" autoComplete="off" spellCheck={false} /></label>
      )}
      <ModelPicker catalog={catalog} value={form.model} label="默认模型" testId="instance-model"
        onChange={(model) => set({ model })} />
      <label className="m5-field"><span className="m5-field-label">默认 effort</span>
        <select className="m5-select" value={form.effort} disabled={caps === null || caps.efforts.length === 0}
          onChange={(e) => set({ effort: e.target.value })}>
          <option value="">{caps !== null && caps.efforts.length === 0 ? "这家传不进 effort" : "不设（不传）"}</option>
          {(caps?.efforts ?? []).map((effort) => <option key={effort} value={effort}>{effort}</option>)}
        </select></label>
      <label className="m5-field"><span className="m5-field-label">默认权限</span>
        <select className="m5-select" value={form.permission} disabled={caps === null} data-testid="instance-permission"
          onChange={(e) => { if (confirmFullAccess(e.target.value)) set({ permission: e.target.value }); }}>
          <option value="">不设（工作区内自动、工作区外和网络要批）</option>
          <PermissionOptions info={presetInfo} nativeModes={caps?.permission_modes ?? []} />
        </select>
        {caps?.permission_note != null && <span className="m5-hint">{caps.permission_note}</span>}
        {form.permission !== "" && (
          <span className={isDangerousPermission(form.permission) || form.permission === "full_access" ? "m5-warn-text" : "m5-hint"}>
            {presetNote(presetInfo, form.permission) ?? permissionNote(harness, form.permission)}
          </span>
        )}
      </label>
    </>
  );
}

function CreateInstance({ harness, data, onCancel, onDone, onGoProviders }: {
  readonly harness: string;
  readonly data: Loaded;
  readonly onCancel: () => void;
  readonly onDone: (instance: ExecutorInstanceView) => Promise<void>;
  readonly onGoProviders?: (() => void) | undefined;
}) {
  const descriptor = data.harnesses.find((h) => h.id === harness);
  const support = data.providerSupport.find((s) => s.harness === harness);
  const fits = data.providers.filter((provider) => {
    if (provider.official) return provider.official_harness === harness;
    if (provider.harness_scope.length > 0 && !provider.harness_scope.includes(harness)) return false;
    const protocol = provider.protocol === "local" ? "openai_compat" : provider.protocol;
    return support?.protocols.includes(protocol as never) ?? false;
  });
  const [name, setName] = useState(`${descriptor?.name ?? harness} 实例`);
  const [providerId, setProviderId] = useState(fits.find((p) => !p.official)?.id ?? fits[0]?.id ?? "");
  const [form, setForm] = useState({ slot: "", profile: "", model: null as string | null, effort: "", permission: "" });
  const [homeMode, setHomeMode] = useState<"managed" | "external">("managed");
  const [externalPath, setExternalPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const caps = useCapabilities(harness, form.slot === "" ? null : form.slot);
  const provider = data.providers.find((p) => p.id === providerId);
  const catalog: ModelCatalogView | null = useMemo(() => {
    if (provider === undefined) return null;
    const modelSupport = data.modelSupport.find((s) => s.harness === harness);
    return {
      harness, instance_id: null, provider_id: provider.id,
      accepts_model: modelSupport?.accepts_model ?? true,
      handfill_allowed: modelSupport?.accepts_model ?? true,
      entries: provider.models, fetched_at: provider.models_fetched_at,
      unavailable_reason: modelSupport?.accepts_model === false ? modelSupport.catalog_note
        : provider.models.length === 0 ? (modelSupport?.catalog_note ?? "目录是空的，手填能用。") : null,
      handfill_note: "手填的模型 ID 会原样传给工具，没验证过它存在。",
    };
  }, [provider, harness, data.modelSupport]);

  return (
    <article className="m5-card">
      <h4 className="m5-card-title">给 {descriptor?.name ?? harness} 建实例</h4>
      <ErrorLine message={error} />
      {support?.blocked_reason != null && <p className="m5-warn-text">{support.blocked_reason}</p>}
      {fits.length === 0 && (
        <p className="m5-hint">没有能挂这家的供应商。{onGoProviders && <button type="button" className="btn btn-secondary btn-sm" onClick={onGoProviders}>去加供应商</button>}</p>
      )}
      <div className="m5-form-grid">
        <label className="m5-field"><span className="m5-field-label">名字</span>
          <input className="m5-input" value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label className="m5-field"><span className="m5-field-label">供应商</span>
          <select className="m5-select" value={providerId} onChange={(e) => { setProviderId(e.target.value); setForm((v) => ({ ...v, model: null })); }}>
            {fits.map((item) => (
              <option key={item.id} value={item.id}>
                {item.official ? `${item.name}（官方登录）` : `${item.name} · ${credentialLabel(item.credential, item.auth_type)}`}
              </option>
            ))}
          </select>
          {provider !== undefined && !provider.official && provider.credential?.set !== true && provider.auth_type !== "none" && (
            <span className="m5-warn-text">这个供应商还没录 Key。实例能建，但发消息会当场报错——去供应商页补。</span>
          )}
        </label>
        <SlotAndDefaults harness={harness} caps={caps} catalog={catalog} form={form} set={(patch) => setForm((v) => ({ ...v, ...patch }))} />
        <div className="m5-field m5-field-full">
          <span className="m5-field-label">目录</span>
          <label className="m5-check"><input type="radio" checked={homeMode === "managed"} onChange={() => setHomeMode("managed")} />受管隔离目录（推荐，默认是空的，积累可以之后导入）</label>
          <label className="m5-check"><input type="radio" checked={homeMode === "external"} onChange={() => setHomeMode("external")} />引用我已有的原生目录</label>
          {homeMode === "external" && (
            <>
              <input className="m5-input" value={externalPath} placeholder="原生目录绝对路径" autoComplete="off" spellCheck={false} onChange={(e) => setExternalPath(e.target.value)} />
              <span className="m5-warn-text">后果说清：原生记忆、配置漂移、多个实例共享同一个目录都跟着来，NexusCore 和你在终端里的改动会互相看见。选它得是你显式选的。</span>
            </>
          )}
        </div>
      </div>
      <div className="m5-form-actions">
        <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel}>取消</button>
        <button type="button" className="btn btn-primary btn-sm" disabled={busy || providerId === "" || name.trim() === "" || (homeMode === "external" && externalPath.trim() === "")}
          onClick={() => void (async () => {
            setBusy(true); setError(null);
            try {
              const instance = await a5Api.createInstance({
                name: name.trim(), harness, provider_id: providerId,
                slot: form.slot === "" ? null : form.slot,
                profile: form.profile.trim() === "" ? null : form.profile.trim(),
                defaults: {
                  model: form.model,
                  effort: form.effort === "" ? null : form.effort,
                  permission_preset: form.permission === "" ? null : form.permission,
                },
                home: homeMode === "managed" ? { mode: "managed" } : { mode: "external", path: externalPath.trim() },
              });
              await onDone(instance);
            } catch (cause) { setError(m5ErrorMessage(cause)); }
            finally { setBusy(false); }
          })()}>建实例</button>
      </div>
    </article>
  );
}

function InstanceDetail({ instance, provider, data, nonce, onChanged, onDeleted, onNotice }: {
  readonly instance: ExecutorInstanceView;
  readonly provider: ProviderView;
  readonly data: Loaded;
  readonly nonce: number;
  readonly onChanged: (message?: string) => Promise<void>;
  readonly onDeleted: () => Promise<void>;
  readonly onNotice: (notice: UiNotice) => void;
}) {
  const descriptor = data.harnesses.find((h) => h.id === instance.harness);
  const support = data.providerSupport.find((s) => s.harness === instance.harness);
  const initial = useMemo(() => ({
    name: instance.name,
    provider_id: instance.provider_id,
    slot: instance.slot ?? "",
    profile: instance.profile ?? "",
    model: instance.defaults.model,
    effort: instance.defaults.effort ?? "",
    permission: instance.defaults.permission_preset ?? "",
    enabled: instance.enabled,
    quota_pool_id: instance.quota_pool_id ?? "",
    subscription_account_id: instance.subscription_account_id ?? "",
    proxy: instance.request_overrides.proxy ?? "",
    timeout_ms: instance.request_overrides.timeout_ms?.toString() ?? "",
    retries: instance.request_overrides.retries?.toString() ?? "",
  }), [instance]);
  const [form, setForm] = useState(initial);
  const [catalog, setCatalog] = useState<ModelCatalogView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [cloneName, setCloneName] = useState("");
  useEffect(() => { setForm(initial); }, [initial]);
  useEffect(() => {
    let alive = true;
    a5Api.instanceModelCatalog(instance.id).then((next) => { if (alive) setCatalog(next); }).catch(() => undefined);
    return () => { alive = false; };
  }, [instance.id, nonce]);
  const caps = useCapabilities(instance.harness, form.slot === "" ? null : form.slot);
  const dirty = dirtyFields(initial as unknown as Record<string, unknown>, form as unknown as Record<string, unknown>).length > 0;
  const fits = data.providers.filter((item) => item.official
    ? item.official_harness === instance.harness
    : (item.harness_scope.length === 0 || item.harness_scope.includes(instance.harness))
      && (support?.protocols.includes((item.protocol === "local" ? "openai_compat" : item.protocol) as never) ?? false));

  const save = async (): Promise<void> => {
    setBusy(true); setError(null);
    try {
      const number = (value: string): number | null => value.trim() === "" ? null : Number(value);
      const result = await a5Api.patchInstance(instance.id, {
        name: form.name, provider_id: form.provider_id,
        slot: form.slot === "" ? null : form.slot,
        profile: form.profile.trim() === "" ? null : form.profile.trim(),
        defaults: { model: form.model, effort: form.effort === "" ? null : form.effort, permission_preset: form.permission === "" ? null : form.permission },
        enabled: form.enabled,
        quota_pool_id: form.quota_pool_id === "" ? null : form.quota_pool_id,
        subscription_account_id: form.subscription_account_id === "" ? null : form.subscription_account_id,
        request_overrides: { proxy: form.proxy.trim() === "" ? null : form.proxy.trim(), timeout_ms: number(form.timeout_ms), retries: number(form.retries) },
      });
      await onChanged(`存好了。供应商和模型下一轮生效，槽位和权限默认值对新会话生效。${impactSummary(result.impact) ?? ""}`);
    } catch (cause) { setError(m5ErrorMessage(cause)); }
    finally { setBusy(false); }
  };

  return (
    <div className="a5-stack">
      <article className="m5-card">
        <div className="m5-card-head">
          <div>
            <h4 className="m5-card-title">{instance.name}</h4>
            <div className="m5-muted">{descriptor === undefined ? instance.harness : `${installAxisLabel(descriptor)} · ${verificationAxisLabel(descriptor)}`}{descriptor?.run_warning ? ` · ${descriptor.run_warning}` : ""}</div>
          </div>
          <label className="m5-check"><input type="checkbox" checked={form.enabled} onChange={(e) => setForm((v) => ({ ...v, enabled: e.target.checked }))} />启用</label>
        </div>
        <ErrorLine message={error} />
        {support?.blocked_reason != null && !provider.official && <p className="m5-warn-text">{support.blocked_reason}</p>}
        <div className="m5-form-grid">
          <label className="m5-field"><span className="m5-field-label">名字</span>
            <input className="m5-input" value={form.name} onChange={(e) => setForm((v) => ({ ...v, name: e.target.value }))} /></label>
          <label className="m5-field"><span className="m5-field-label">供应商</span>
            <select className="m5-select" value={form.provider_id} onChange={(e) => setForm((v) => ({ ...v, provider_id: e.target.value, model: null }))}>
              {fits.map((item) => <option key={item.id} value={item.id}>{item.official ? `${item.name}（官方登录）` : item.name}</option>)}
            </select>
            {form.provider_id !== instance.provider_id && <span className="m5-hint">换供应商对下一轮生效；已有原生会话的上游就变了，缓存之类的东西别指望还在。</span>}
          </label>
          <SlotAndDefaults harness={instance.harness} caps={caps} catalog={catalog}
            form={form} set={(patch) => setForm((v) => ({ ...v, ...patch }))} />
          <label className="m5-field"><span className="m5-field-label">订阅账号</span>
            <select className="m5-select" value={form.subscription_account_id} onChange={(e) => setForm((v) => ({ ...v, subscription_account_id: e.target.value }))}>
              <option value="">不挂账号</option>
              {data.accounts.filter((a) => a.harness === instance.harness).map((a) => <option key={a.id} value={a.id}>{a.name}{a.plan ? `（${a.plan}）` : ""}</option>)}
            </select></label>
          <label className="m5-field"><span className="m5-field-label">额度池</span>
            <select className="m5-select" value={form.quota_pool_id} onChange={(e) => setForm((v) => ({ ...v, quota_pool_id: e.target.value }))}>
              <option value="">不直接挂池</option>
              {data.pools.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select></label>
          <details className="m5-field-full">
            <summary>高级：这家的专属设置</summary>
            <div className="a5-stack-sm">
              <p className="m5-hint">
                凭据通道：{{ env: "子进程环境变量", restricted_file_per_run: "轮次期间的受限文件（0600，轮次结束就 scrub）", official_login: "官方登录", none: "无" }[support?.credential_channel ?? "none"]}。
                隔离：{support?.isolation}。证据等级：{support?.evidence}。
              </p>
              <p className="m5-hint">{support?.custom_base_url.note}</p>
              <div className="m5-form-grid">
                <label className="m5-field"><span className="m5-field-label">实例代理（盖过供应商的）</span>
                  <input className="m5-input" value={form.proxy} onChange={(e) => setForm((v) => ({ ...v, proxy: e.target.value }))} autoComplete="off" spellCheck={false} /></label>
                <label className="m5-field"><span className="m5-field-label">超时 ms</span>
                  <input className="m5-input" inputMode="numeric" value={form.timeout_ms} onChange={(e) => setForm((v) => ({ ...v, timeout_ms: e.target.value }))} /></label>
                <label className="m5-field"><span className="m5-field-label">重试</span>
                  <input className="m5-input" inputMode="numeric" value={form.retries} onChange={(e) => setForm((v) => ({ ...v, retries: e.target.value }))} /></label>
              </div>
              <p className="m5-hint">超时是整轮上限，公共运行时真强制（等审批不算）；重试次数真生效：瞬时失败退避后自动再试到这个上限，要你动手的错误直接停。实例环境变量现在只能经接口设，界面还没给编辑器——不装作有。</p>
            </div>
          </details>
        </div>
        <UnsavedBar dirty={dirty} busy={busy} onSave={() => void save()} onDiscard={() => setForm(initial)} />
        {!provider.official && (
          <CredentialField label="实例专属 Key（不设就用供应商的）" credential={instance.credential} busy={busy}
            onSave={async (secret) => {
              setBusy(true);
              try { await a5Api.putInstanceCredential(instance.id, secret); await onChanged("实例专属 Key 存好了，它会盖过供应商的那把。"); return true; }
              catch (cause) { setError(m5ErrorMessage(cause)); return false; }
              finally { setBusy(false); }
            }}
            onClear={async () => { await a5Api.clearInstanceCredential(instance.id); await onChanged("实例 Key 清除了，回到供应商的那把。"); }}
            onImport={async (path, variable) => {
              setBusy(true);
              try { await a5Api.importInstanceCredential(instance.id, { kind: "env_file", path, variable }); await onChanged("Key 从本机文件导入了。"); return true; }
              catch (cause) { setError(m5ErrorMessage(cause)); return false; }
              finally { setBusy(false); }
            }} />
        )}
      </article>

      <LoginSection instance={instance} provider={provider} onNotice={onNotice} onChanged={async () => onChanged()} />
      <ConnectionTestSection instance={instance} />
      <EffectiveConfigSection instance={instance} nonce={nonce} />
      <ManagedConfigSection instance={instance} nonce={nonce} onNotice={onNotice} />
      <NativeAssetsSection instance={instance} onNotice={onNotice} />

      <article className="m5-card">
        <h4 className="m5-card-title">克隆和删除</h4>
        <div className="a5-inline a5-wrap">
          <input className="m5-input a5-grow" value={cloneName} placeholder={`${instance.name} 副本`} onChange={(e) => setCloneName(e.target.value)} />
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy}
            onClick={() => void (async () => {
              setBusy(true);
              try { const next = await a5Api.cloneInstance(instance.id, cloneName.trim() === "" ? `${instance.name} 副本` : cloneName.trim()); await onChanged(`克隆成「${next.name}」了，新目录、新账本，原实例没动。凭据不跟着克隆。`); }
              catch (cause) { setError(m5ErrorMessage(cause)); }
              finally { setBusy(false); }
            })()}>克隆实例</button>
        </div>
        {confirmDelete === null ? (
          <button type="button" className="btn btn-sm m5-btn-danger a5-self-start" disabled={busy}
            onClick={() => void a5Api.instanceImpact(instance.id).then((impact) => setConfirmDelete(
              `${impactSummary(impact) ?? ""} 绑着它的会话会解绑（会话本身不删），受管目录留在磁盘上。`,
            )).catch((c: unknown) => setError(m5ErrorMessage(c)))}>删除实例…</button>
        ) : (
          <>
            <p className="m5-hint" role="alert">{confirmDelete}</p>
            <div className="a5-inline">
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirmDelete(null)}>算了</button>
              <button type="button" className="btn btn-sm m5-btn-danger" disabled={busy}
                onClick={() => void (async () => {
                  setBusy(true);
                  try { await a5Api.deleteInstance(instance.id); await onDeleted(); }
                  catch (cause) { setError(m5ErrorMessage(cause)); }
                  finally { setBusy(false); }
                })()}>真删</button>
            </div>
          </>
        )}
      </article>
    </div>
  );
}
