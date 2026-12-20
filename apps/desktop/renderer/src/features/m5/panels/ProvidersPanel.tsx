import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  HarnessProviderSupport,
  ModelCatalogEntry,
  ProviderView,
  VaultState,
} from "@nexuscore/contracts";
import { a5Api } from "../a5Api.js";
import { APPLIES_LABELS, MODEL_SOURCE_LABELS, PROTOCOL_LABELS, credentialLabel, dirtyFields, formatTokens, impactSummary, timeAgo } from "../a5Logic.js";
import { CredentialField, UnsavedBar } from "../a5Ui.js";
import { m5ErrorMessage } from "../api.js";
import type { M5ToastFn } from "../strings.js";
import { EmptyHint, ErrorLine, Notice, type UiNotice } from "../ui.js";

/**
 * 供应商与凭据（A5）。A4 的数据层早就真了，这页是它的脸：
 * 加供应商、录 Key（只写不读）、拉/手填模型目录、看影响、删之前先看谁引用它。
 * 官方订阅也列在这里，但它的配置面是登录和模型，界面不给 Base URL 框。
 */

export interface ProvidersPanelProps {
  readonly refreshNonce?: number | undefined;
  readonly onToast?: M5ToastFn | undefined;
  readonly focusId?: string | null | undefined;
}

export function ProvidersPanel({ refreshNonce = 0, onToast, focusId }: ProvidersPanelProps) {
  const [providers, setProviders] = useState<ProviderView[]>([]);
  const [support, setSupport] = useState<readonly HarnessProviderSupport[]>([]);
  const [vault, setVault] = useState<VaultState | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<UiNotice | null>(null);

  const reload = useCallback(async () => {
    setError(null);
    try {
      const [list, declared, vaultState] = await Promise.all([a5Api.listProviders(), a5Api.providerSupport(), a5Api.vault()]);
      setProviders(list);
      setSupport(declared.harnesses);
      setVault(vaultState);
    } catch (cause) {
      setError(m5ErrorMessage(cause));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void reload(); }, [reload, refreshNonce]);
  useEffect(() => { if (focusId) setSelected(focusId); }, [focusId]);

  const custom = providers.filter((p) => !p.official);
  const official = providers.filter((p) => p.official);
  const current = providers.find((p) => p.id === selected) ?? null;

  return (
    <section className="m5-panel" aria-label="供应商与凭据">
      <div className="m5-panel-head">
        <div>
          <h3 className="m5-panel-title">供应商与凭据</h3>
          <p className="m5-hint">一个供应商能被多个实例引用。保存之后真传递到子进程——改了 Base URL，下一轮就打新地址，连接测试能验。</p>
        </div>
        <button type="button" className="btn btn-primary btn-sm" onClick={() => { setCreating(true); setSelected(null); }}>加供应商</button>
      </div>
      <Notice notice={notice} onDismiss={() => setNotice(null)} />
      <ErrorLine message={error} />
      {vault !== null && <VaultCard vault={vault} onChange={(next) => { setVault(next); void reload(); }} onNotice={setNotice} />}
      {loading ? <p className="m5-muted" role="status">正在读供应商…</p> : (
        <div className="a5-split">
          <div className="a5-list" role="listbox" aria-label="供应商列表">
            {custom.length === 0 && <EmptyHint text="还没有自定义供应商。加一个 MiniMax、中转或者本地服务，实例就能挂它。" />}
            {custom.map((provider) => (
              <button key={provider.id} type="button" role="option" aria-selected={selected === provider.id}
                className={`a5-list-item${selected === provider.id ? " is-active" : ""}`}
                onClick={() => { setSelected(provider.id); setCreating(false); }}>
                <strong>{provider.name}</strong>
                <span className="m5-muted">{PROTOCOL_LABELS[provider.protocol]} · {provider.base_url ?? "官方端点"}</span>
                <span className="m5-badge-row">
                  <span className={`m5-badge ${provider.credential?.set || provider.auth_type === "none" ? "m5-badge-ok" : "m5-badge-warn"}`}>{credentialLabel(provider.credential, provider.auth_type)}</span>
                  <span className="m5-badge m5-badge-muted">{provider.models.length} 个模型</span>
                  <span className="m5-badge m5-badge-muted">{provider.instance_count} 个实例</span>
                </span>
              </button>
            ))}
            <h4 className="m5-subsection-title">官方订阅</h4>
            <p className="m5-hint">订阅家在模型里就是这个特殊供应商。它们的配置面是官方登录和模型目录，不是 Base URL——点进去只能管模型，登录在实例页。</p>
            {official.map((provider) => (
              <button key={provider.id} type="button" role="option" aria-selected={selected === provider.id}
                className={`a5-list-item${selected === provider.id ? " is-active" : ""}`}
                onClick={() => { setSelected(provider.id); setCreating(false); }}>
                <strong>{provider.name}</strong>
                <span className="m5-muted">{provider.official_harness} · {provider.instance_count} 个实例 · {provider.models.length} 个手填模型</span>
              </button>
            ))}
          </div>
          <div className="a5-detail">
            {creating && (
              <CreateProvider support={support} onCancel={() => setCreating(false)}
                onDone={async (provider) => { setCreating(false); await reload(); setSelected(provider.id); setNotice({ kind: "success", message: `供应商「${provider.name}」建好了。下一步：拉模型目录，或者去实例页挂它。` }); onToast?.("success", "供应商已创建"); }} />
            )}
            {!creating && current === null && <EmptyHint text="选左边的供应商看完整配置，或者加一个新的。" />}
            {!creating && current !== null && (
              <ProviderDetail key={current.id} provider={current} support={support}
                onChanged={async (message) => { await reload(); if (message) setNotice({ kind: "success", message }); }}
                onDeleted={async () => { setSelected(null); await reload(); setNotice({ kind: "success", message: "供应商删了。" }); }}
                onNotice={setNotice} />
            )}
          </div>
        </div>
      )}
    </section>
  );
}

function VaultCard({ vault, onChange, onNotice }: {
  readonly vault: VaultState;
  readonly onChange: (next: VaultState) => void;
  readonly onNotice: (notice: UiNotice) => void;
}) {
  const [passphrase, setPassphrase] = useState("");
  const [busy, setBusy] = useState(false);
  const act = async (run: () => Promise<VaultState>): Promise<void> => {
    setBusy(true);
    try { onChange(await run()); setPassphrase(""); }
    catch (cause) { onNotice({ kind: "error", message: m5ErrorMessage(cause) }); }
    finally { setBusy(false); }
  };
  return (
    <article className="m5-card">
      <div className="m5-card-head">
        <h4 className="m5-card-title">凭据库</h4>
        <span className={`m5-badge ${vault.passphrase_state === "locked" || vault.passphrase_state === "uninitialized" ? "m5-badge-warn" : "m5-badge-ok"}`}>
          {{ not_needed: "系统凭据库在管", uninitialized: "还没设口令", locked: "锁着", unlocked: "已解锁" }[vault.passphrase_state]}
        </span>
      </div>
      <p className="m5-hint">{vault.backend.label}。{vault.backend.strength}{vault.backend.verified_here ? "" : "（这台机器上还没真验过这个后端，老实说。）"}</p>
      {vault.alternatives.filter((a) => !a.available && a.unavailable_reason !== null).map((a) => (
        <p key={a.id} className="m5-hint">{a.label}用不了：{a.unavailable_reason}</p>
      ))}
      {vault.passphrase_state === "uninitialized" && (
        <div className="a5-inline a5-wrap">
          <input className="m5-input a5-grow" type="password" value={passphrase} placeholder="设一个口令（忘了就只能重新录 Key）" autoComplete="new-password" onChange={(e) => setPassphrase(e.target.value)} />
          <button type="button" className="btn btn-primary btn-sm" disabled={busy || passphrase === ""} onClick={() => void act(() => a5Api.vaultInitialize(passphrase))}>建立加密库</button>
        </div>
      )}
      {vault.passphrase_state === "locked" && (
        <div className="a5-inline a5-wrap">
          <input className="m5-input a5-grow" type="password" value={passphrase} placeholder="口令" autoComplete="current-password" onChange={(e) => setPassphrase(e.target.value)} />
          <button type="button" className="btn btn-primary btn-sm" disabled={busy || passphrase === ""} onClick={() => void act(() => a5Api.vaultUnlock(passphrase))}>解锁</button>
          <span className="m5-hint">锁着的时候录不了 Key、也跑不了要 Key 的实例。口令只在内存里。</span>
        </div>
      )}
      {vault.passphrase_state === "unlocked" && (
        <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void act(() => a5Api.vaultLock())}>锁定</button>
      )}
    </article>
  );
}

const PRESETS = [
  { name: "MiniMax（国内）", protocol: "openai_compat", base_url: "https://api.minimaxi.com/v1", note: "2026-12-20 真拉过目录，11 个模型" },
  { name: "MiniMax Anthropic 兼容", protocol: "anthropic_compat", base_url: "https://api.minimaxi.com/anthropic", note: "Claude Code 工具桥真调通用的就是这条" },
  { name: "DeepSeek", protocol: "openai_compat", base_url: "https://api.deepseek.com/v1", note: "地址按官方文档，这台机器没真连过" },
  { name: "本地 OpenAI 兼容", protocol: "local", base_url: "http://127.0.0.1:11434/v1", note: "Ollama 之类的本地服务，通常不需要 Key" },
] as const;

function CreateProvider({ support, onCancel, onDone }: {
  readonly support: readonly HarnessProviderSupport[];
  readonly onCancel: () => void;
  readonly onDone: (provider: ProviderView) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [protocol, setProtocol] = useState<"openai_compat" | "anthropic_compat" | "local">("openai_compat");
  const [baseUrl, setBaseUrl] = useState("");
  const [authType, setAuthType] = useState<"api_key" | "none">("api_key");
  const [apiKey, setApiKey] = useState("");
  const [scope, setScope] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fits = support.filter((item) => item.protocols.includes(protocol === "local" ? "openai_compat" : protocol));

  return (
    <article className="m5-card">
      <h4 className="m5-card-title">加供应商</h4>
      <div className="m5-badge-row">
        {PRESETS.map((preset) => (
          <button key={preset.name} type="button" className="btn btn-secondary btn-sm" title={preset.note}
            onClick={() => { setName(preset.name); setProtocol(preset.protocol); setBaseUrl(preset.base_url); setAuthType(preset.protocol === "local" ? "none" : "api_key"); }}>
            {preset.name}
          </button>
        ))}
      </div>
      <p className="m5-hint">预设只是帮你填地址，Key 还得自己给。地址对不对，拉一次模型目录就知道了。</p>
      <ErrorLine message={error} />
      <div className="m5-form-grid">
        <label className="m5-field"><span className="m5-field-label">名字</span>
          <input className="m5-input" value={name} onChange={(e) => setName(e.target.value)} placeholder="比如 MiniMax 国内" /></label>
        <label className="m5-field"><span className="m5-field-label">协议</span>
          <select className="m5-select" value={protocol} onChange={(e) => setProtocol(e.target.value as typeof protocol)}>
            <option value="openai_compat">OpenAI 兼容</option>
            <option value="anthropic_compat">Anthropic 兼容</option>
            <option value="local">本地服务</option>
          </select></label>
        <label className="m5-field m5-field-full"><span className="m5-field-label">Base URL</span>
          <input className="m5-input" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://api.example.com/v1" autoComplete="off" spellCheck={false} /></label>
        <label className="m5-field"><span className="m5-field-label">认证</span>
          <select className="m5-select" value={authType} onChange={(e) => setAuthType(e.target.value as typeof authType)}>
            <option value="api_key">API Key</option><option value="none">不需要</option>
          </select></label>
        {authType === "api_key" && (
          <label className="m5-field"><span className="m5-field-label">API Key（可稍后补）</span>
            <input className="m5-input" type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} autoComplete="off" /></label>
        )}
      </div>
      <p className="m5-hint">
        这个协议现在能挂的执行器：{fits.length === 0 ? "一家都没有" : fits.map((f) => f.harness).join("、")}。
        {fits.filter((f) => f.blocked_reason !== null).map((f) => ` ${f.harness} 还没放行自定义供应商（${f.blocked_reason}）`).join("")}
      </p>
      <div className="m5-field">
        <span className="m5-field-label">适用范围（不勾 = 不限，仍要过每家的协议声明）</span>
        <div className="m5-check-row">
          {fits.map((item) => (
            <label key={item.harness} className="m5-check">
              <input type="checkbox" checked={scope.includes(item.harness)}
                onChange={(e) => setScope((v) => e.target.checked ? [...v, item.harness] : v.filter((h) => h !== item.harness))} />
              {item.harness}
            </label>
          ))}
        </div>
      </div>
      <div className="m5-form-actions">
        <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel}>取消</button>
        <button type="button" className="btn btn-primary btn-sm" disabled={busy || name.trim() === ""}
          onClick={() => void (async () => {
            setBusy(true); setError(null);
            const key = apiKey.trim(); setApiKey("");
            try {
              const provider = await a5Api.createProvider({
                name: name.trim(), protocol,
                base_url: baseUrl.trim() === "" ? null : baseUrl.trim(),
                auth_type: authType,
                ...(key === "" ? {} : { api_key: key }),
                ...(scope.length > 0 ? { harness_scope: scope } : {}),
              });
              await onDone(provider);
            } catch (cause) { setError(m5ErrorMessage(cause)); }
            finally { setBusy(false); }
          })()}>建供应商</button>
      </div>
    </article>
  );
}

function ProviderDetail({ provider, support, onChanged, onDeleted, onNotice }: {
  readonly provider: ProviderView;
  readonly support: readonly HarnessProviderSupport[];
  readonly onChanged: (message?: string) => Promise<void>;
  readonly onDeleted: () => Promise<void>;
  readonly onNotice: (notice: UiNotice) => void;
}) {
  const initial = useMemo(() => ({
    name: provider.name,
    base_url: provider.base_url ?? "",
    default_model: provider.default_model ?? "",
    timeout_ms: provider.request_overrides.timeout_ms?.toString() ?? "",
    retries: provider.request_overrides.retries?.toString() ?? "",
    proxy: provider.request_overrides.proxy ?? "",
    harness_scope: provider.harness_scope.join(","),
  }), [provider]);
  const [form, setForm] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [impactText, setImpactText] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  useEffect(() => { setForm(initial); }, [initial]);
  const dirty = dirtyFields(initial, form).length > 0;
  const set = (key: keyof typeof form, value: string): void => setForm((v) => ({ ...v, [key]: value }));

  const save = async (): Promise<void> => {
    setBusy(true); setError(null);
    try {
      const number = (value: string): number | null => value.trim() === "" ? null : Number(value);
      const result = await a5Api.patchProvider(provider.id, provider.official
        ? { name: form.name, default_model: form.default_model.trim() === "" ? null : form.default_model.trim() }
        : {
            name: form.name,
            base_url: form.base_url.trim() === "" ? null : form.base_url.trim(),
            default_model: form.default_model.trim() === "" ? null : form.default_model.trim(),
            harness_scope: form.harness_scope === "" ? [] : form.harness_scope.split(","),
            request_overrides: { timeout_ms: number(form.timeout_ms), retries: number(form.retries), proxy: form.proxy.trim() === "" ? null : form.proxy.trim() },
          });
      const pending = Array.isArray(result.raw["pending_instances"]) ? (result.raw["pending_instances"] as unknown[]).length : 0;
      setImpactText(impactSummary(result.impact));
      await onChanged(`存好了，下一轮生效。${pending > 0 ? `${pending} 个实例的受管配置还没应用，去实例页应用。` : "引用它的实例配置已经重新生成。"}`);
    } catch (cause) { setError(m5ErrorMessage(cause)); }
    finally { setBusy(false); }
  };

  return (
    <div className="a5-stack">
      <article className="m5-card">
        <div className="m5-card-head">
          <h4 className="m5-card-title">{provider.name}</h4>
          <span className="m5-badge m5-badge-muted">{PROTOCOL_LABELS[provider.protocol]}</span>
        </div>
        <ErrorLine message={error} />
        {provider.official && (
          <p className="m5-hint">官方订阅删不掉、也改不了端点。想用 API Key 就新建供应商；想登录去实例页，那里拉起的是官方工具自己的登录流程。</p>
        )}
        <div className="m5-form-grid">
          <label className="m5-field"><span className="m5-field-label">名字</span>
            <input className="m5-input" value={form.name} onChange={(e) => set("name", e.target.value)} /></label>
          {!provider.official && (
            <label className="m5-field m5-field-full"><span className="m5-field-label">Base URL <span className="m5-muted">{APPLIES_LABELS["next_run"]}</span></span>
              <input className="m5-input" value={form.base_url} onChange={(e) => set("base_url", e.target.value)} autoComplete="off" spellCheck={false} placeholder="空 = 工具自己的官方端点" /></label>
          )}
          <label className="m5-field m5-field-full"><span className="m5-field-label">默认模型</span>
            <input className="m5-input" value={form.default_model} onChange={(e) => set("default_model", e.target.value)} list={`models-${provider.id}`} autoComplete="off" spellCheck={false} placeholder="从目录选，或者手填（手填标未验证）" />
            <datalist id={`models-${provider.id}`}>{provider.models.map((m) => <option key={m.id} value={m.id} />)}</datalist>
          </label>
          {!provider.official && (
            <>
              <label className="m5-field"><span className="m5-field-label">代理</span>
                <input className="m5-input" value={form.proxy} onChange={(e) => set("proxy", e.target.value)} placeholder="http://127.0.0.1:7890" autoComplete="off" spellCheck={false} /></label>
              <label className="m5-field"><span className="m5-field-label">超时 ms</span>
                <input className="m5-input" inputMode="numeric" value={form.timeout_ms} onChange={(e) => set("timeout_ms", e.target.value)} /></label>
              <label className="m5-field"><span className="m5-field-label">重试次数</span>
                <input className="m5-input" inputMode="numeric" value={form.retries} onChange={(e) => set("retries", e.target.value)} /></label>
              <div className="m5-field m5-field-full">
                <span className="m5-field-label">适用范围（全不勾 = 不限）</span>
                <div className="m5-check-row">
                  {support.filter((s) => s.protocols.includes(provider.protocol === "local" ? "openai_compat" : provider.protocol as never)).map((item) => {
                    const scope = form.harness_scope === "" ? [] : form.harness_scope.split(",");
                    return (
                      <label key={item.harness} className="m5-check">
                        <input type="checkbox" checked={scope.includes(item.harness)}
                          onChange={(e) => set("harness_scope", (e.target.checked ? [...scope, item.harness] : scope.filter((h) => h !== item.harness)).join(","))} />
                        {item.harness}
                      </label>
                    );
                  })}
                </div>
                <p className="m5-hint">代理是真生效的（只给这个供应商的子进程）；超时是整轮上限真生效（等审批不算）；重试次数真生效：网络、被杀、超时、原生会话找不到这类瞬时失败会退避重试到上限，限流等窗口不吃次数，要你登录/换 Key 的直接停。</p>
              </div>
            </>
          )}
        </div>
        {impactText !== null && <p className="m5-hint" role="status">{impactText}</p>}
        <UnsavedBar dirty={dirty} busy={busy} onSave={() => void save()} onDiscard={() => setForm(initial)} />
        {!provider.official && (
          <CredentialField credential={provider.credential} authType={provider.auth_type} busy={busy}
            onSave={async (secret) => {
              setBusy(true);
              try {
                const result = await a5Api.putProviderCredential(provider.id, secret);
                await onChanged(`Key 存进凭据库了（末四位 ${result.credential.last4 ?? ""}）。${result.running_turns_keep_old_secret > 0 ? `${result.running_turns_keep_old_secret} 轮正在跑，用旧钥匙跑完。` : ""}`);
                return true;
              } catch (cause) { setError(m5ErrorMessage(cause)); return false; }
              finally { setBusy(false); }
            }}
            onClear={async () => { await a5Api.clearProviderCredential(provider.id); await onChanged("Key 清除了。引用它的实例下次运行会当场报错，不会悄悄用别的。"); }}
            onImport={async (path, variable) => {
              setBusy(true);
              try { await a5Api.importProviderCredential(provider.id, { kind: "env_file", path, variable }); await onChanged("Key 从本机文件导入了，明文没经过界面。"); return true; }
              catch (cause) { setError(m5ErrorMessage(cause)); return false; }
              finally { setBusy(false); }
            }} />
        )}
      </article>

      <ModelCatalogEditor provider={provider} onChanged={onChanged} onNotice={onNotice} />

      {!provider.official && (
        <article className="m5-card">
          <h4 className="m5-card-title">删掉这个供应商</h4>
          {confirmDelete === null ? (
            <button type="button" className="btn btn-sm m5-btn-danger" disabled={busy}
              onClick={() => void (async () => {
                try {
                  const impact = await a5Api.providerImpact(provider.id);
                  setConfirmDelete(impact.instances.length > 0
                    ? `还有 ${impact.instances.length} 个实例引用它：${impact.instances.map((i) => i.name).join("、")}。服务端不会留悬空引用，先把这些实例换供应商或删掉。`
                    : "没有实例引用它。Key 会一起从凭据库清掉，这步不能撤销。");
                } catch (cause) { setError(m5ErrorMessage(cause)); }
              })()}>删除…</button>
          ) : (
            <>
              <p className="m5-hint" role="alert">{confirmDelete}</p>
              <div className="a5-inline">
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirmDelete(null)}>算了</button>
                <button type="button" className="btn btn-sm m5-btn-danger" disabled={busy || provider.instance_count > 0}
                  onClick={() => void (async () => {
                    setBusy(true);
                    try { await a5Api.deleteProvider(provider.id); await onDeleted(); }
                    catch (cause) { setError(m5ErrorMessage(cause)); }
                    finally { setBusy(false); }
                  })()}>真删</button>
              </div>
            </>
          )}
        </article>
      )}
    </div>
  );
}

function ModelCatalogEditor({ provider, onChanged, onNotice }: {
  readonly provider: ProviderView;
  readonly onChanged: (message?: string) => Promise<void>;
  readonly onNotice: (notice: UiNotice) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [confirmFetch, setConfirmFetch] = useState(false);
  const [draft, setDraft] = useState({ id: "", label: "", context: "", output: "", multimodal: "" });
  const [error, setError] = useState<string | null>(null);

  const saveModels = async (models: ModelCatalogEntry[], message: string): Promise<void> => {
    setBusy(true); setError(null);
    try { await a5Api.patchProvider(provider.id, { models }); await onChanged(message); }
    catch (cause) { setError(m5ErrorMessage(cause)); }
    finally { setBusy(false); }
  };

  return (
    <article className="m5-card">
      <div className="m5-card-head">
        <h4 className="m5-card-title">模型目录</h4>
        <span className="m5-muted">{provider.models_fetched_at === null ? "没拉过" : `拉取于 ${timeAgo(provider.models_fetched_at)}`}</span>
      </div>
      <ErrorLine message={error} />
      {!provider.official && provider.base_url !== null && (
        confirmFetch ? (
          <div className="a5-inline a5-wrap">
            <span className="m5-hint">这会向 {provider.base_url}/models 发一次请求（带 Key，不消耗输出额度）。</span>
            <button type="button" className="btn btn-primary btn-sm" disabled={busy}
              onClick={() => void (async () => {
                setBusy(true); setConfirmFetch(false); setError(null);
                try {
                  const result = await a5Api.fetchProviderModels(provider.id);
                  await onChanged(`拉回 ${result.fetched} 个模型。${result.note}`);
                } catch (cause) {
                  setError(`${m5ErrorMessage(cause)} 目录拉不到不挡路：下面手填一样能用，只是标未验证。`);
                } finally { setBusy(false); }
              })()}>发请求拉取</button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirmFetch(false)}>算了</button>
          </div>
        ) : (
          <button type="button" className="btn btn-secondary btn-sm a5-self-start" disabled={busy} onClick={() => setConfirmFetch(true)}>
            拉取模型目录（会发请求）
          </button>
        )
      )}
      {provider.official && <p className="m5-hint">官方订阅没有可拉的目录。把你知道的模型 ID 手填进来，实例和会话就能选——手填的一直标未验证，真调用过了你自己心里有数。</p>}
      {provider.models.length === 0
        ? <EmptyHint text="目录是空的。空不等于不能选模型：会话里能手填，这里手填一次以后就不用重复打。" />
        : (
          <div className="m5-table-wrap"><table className="m5-table">
            <thead><tr><th>模型</th><th>来源</th><th>上下文</th><th>输出</th><th>多模态</th><th /></tr></thead>
            <tbody>
              {provider.models.map((model) => (
                <tr key={model.id}>
                  <td><strong>{model.id}</strong>{provider.default_model === model.id && <span className="m5-badge m5-badge-accent">默认</span>}{model.label !== model.id && <div className="m5-muted">{model.label}</div>}</td>
                  <td><span className={`m5-badge ${model.source === "user_entered" ? "m5-badge-warn" : "m5-badge-muted"}`}>{MODEL_SOURCE_LABELS[model.source]}</span></td>
                  <td>{formatTokens(model.context_tokens)}</td>
                  <td>{formatTokens(model.max_output_tokens)}</td>
                  <td>{model.multimodal === null ? "未知" : model.multimodal ? "是" : "否"}</td>
                  <td className="a5-inline">
                    {provider.default_model !== model.id && (
                      <button type="button" className="btn btn-ghost btn-sm" disabled={busy}
                        onClick={() => void (async () => { await a5Api.patchProvider(provider.id, { default_model: model.id }); await onChanged(`默认模型设成 ${model.id}，下一轮生效。`); })()}>设默认</button>
                    )}
                    <button type="button" className="btn btn-ghost btn-sm" disabled={busy} aria-label={`移除 ${model.id}`}
                      onClick={() => void saveModels(provider.models.filter((m) => m.id !== model.id), `目录里移除了 ${model.id}。已经选了它的会话不受影响。`)}>移除</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      <div className="m5-form-grid">
        <label className="m5-field"><span className="m5-field-label">手填模型 ID</span>
          <input className="m5-input" value={draft.id} onChange={(e) => setDraft({ ...draft, id: e.target.value })} placeholder="比如 gpt-6-luna" autoComplete="off" spellCheck={false} /></label>
        <label className="m5-field"><span className="m5-field-label">显示名（可选）</span>
          <input className="m5-input" value={draft.label} onChange={(e) => setDraft({ ...draft, label: e.target.value })} /></label>
        <label className="m5-field"><span className="m5-field-label">上下文 token（不知道就空着）</span>
          <input className="m5-input" inputMode="numeric" value={draft.context} onChange={(e) => setDraft({ ...draft, context: e.target.value })} placeholder="512000" /></label>
        <label className="m5-field"><span className="m5-field-label">输出上限</span>
          <input className="m5-input" inputMode="numeric" value={draft.output} onChange={(e) => setDraft({ ...draft, output: e.target.value })} /></label>
        <label className="m5-field"><span className="m5-field-label">多模态</span>
          <select className="m5-select" value={draft.multimodal} onChange={(e) => setDraft({ ...draft, multimodal: e.target.value })}>
            <option value="">不知道</option><option value="yes">是</option><option value="no">否</option>
          </select></label>
      </div>
      <button type="button" className="btn btn-secondary btn-sm a5-self-start" disabled={busy || draft.id.trim() === "" || provider.models.some((m) => m.id === draft.id.trim())}
        onClick={() => void (async () => {
          const id = draft.id.trim();
          await saveModels([...provider.models, {
            id, label: draft.label.trim() === "" ? id : draft.label.trim(), source: "user_entered",
            context_tokens: draft.context.trim() === "" ? null : Number(draft.context),
            max_output_tokens: draft.output.trim() === "" ? null : Number(draft.output),
            multimodal: draft.multimodal === "" ? null : draft.multimodal === "yes",
            efforts: [],
          }], `${id} 进目录了，标手填未验证。`);
          setDraft({ id: "", label: "", context: "", output: "", multimodal: "" });
          onNotice({ kind: "info", message: "手填模型不会因为进目录就变成已验证。" });
        })()}>加进目录</button>
    </article>
  );
}
