import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  HarnessProviderSupportView as HarnessProviderSupport,
  ModelCatalogEntry,
  CcHahaImportPreview,
  ProviderView,
  VaultState,
} from "@nexuscore/contracts";
import { a5Api } from "../a5Api.js";
import { APPLIES_LABELS, MODEL_SOURCE_LABELS, PROTOCOL_LABELS, credentialLabel, dirtyFields, formatTokens, impactSummary, timeAgo } from "../a5Logic.js";
import { CredentialField, UnsavedBar } from "../a5Ui.js";
import { m5ErrorMessage } from "../api.js";
import type { M5ToastFn } from "../strings.js";
import { EmptyHint, ErrorLine, Notice, type UiNotice } from "../ui.js";
import { providersText } from "./ProvidersPanel.strings.js";
import { commonText } from "../../../i18n/common.js";
import { lazy } from "../../../i18n/locale.js";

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
    <section className="m5-panel" aria-label={providersText.providersAndCredentials}>
      <div className="m5-panel-head">
        <div>
          <h3 className="m5-panel-title">{providersText.providersAndCredentials}</h3>
          <p className="m5-hint">{providersText.oneProviderCanBackSeveral}</p>
        </div>
        <button type="button" className="btn btn-primary btn-sm" onClick={() => { setCreating(true); setSelected(null); }}>{providersText.addProvider}</button>
      </div>
      <Notice notice={notice} onDismiss={() => setNotice(null)} />
      <ErrorLine message={error} />
      {vault !== null && <VaultCard vault={vault} onChange={(next) => { setVault(next); void reload(); }} onNotice={setNotice} />}
      <CcHahaImportCard onImported={async (message) => { await reload(); setNotice({ kind: "success", message }); }} onNotice={setNotice} />
      {loading ? <p className="m5-muted" role="status">{providersText.readingProviders}</p> : (
        <div className="a5-split">
          <div className="a5-list" role="listbox" aria-label={providersText.providers}>
            {custom.length === 0 && <EmptyHint text={providersText.noCustomProvidersYetAdd} />}
            {custom.map((provider) => (
              <button key={provider.id} type="button" role="option" aria-selected={selected === provider.id}
                className={`a5-list-item${selected === provider.id ? " is-active" : ""}`}
                onClick={() => { setSelected(provider.id); setCreating(false); }}>
                <strong>{provider.name}</strong>
                <span className="m5-muted">{PROTOCOL_LABELS[provider.protocol]} · {provider.base_url ?? providersText.officialEndpoint}</span>
                <span className="m5-badge-row">
                  <span className={`m5-badge ${provider.credential?.set || provider.auth_type === "none" ? "m5-badge-ok" : "m5-badge-warn"}`}>{credentialLabel(provider.credential, provider.auth_type)}</span>
                  <span className="m5-badge m5-badge-muted">{provider.models.length}{providersText.models}</span>
                  <span className="m5-badge m5-badge-muted">{provider.instance_count}{providersText.instances}</span>
                </span>
              </button>
            ))}
            <h4 className="m5-subsection-title">{providersText.officialSubscription}</h4>
            <p className="m5-hint">{providersText.inTheModelASubscription}</p>
            {official.map((provider) => (
              <button key={provider.id} type="button" role="option" aria-selected={selected === provider.id}
                className={`a5-list-item${selected === provider.id ? " is-active" : ""}`}
                onClick={() => { setSelected(provider.id); setCreating(false); }}>
                <strong>{provider.name}</strong>
                <span className="m5-muted">{provider.official_harness} · {provider.instance_count}{providersText.instances2}{provider.models.length}{providersText.handEnteredModels}</span>
              </button>
            ))}
          </div>
          <div className="a5-detail">
            {creating && (
              <CreateProvider support={support} onCancel={() => setCreating(false)}
                onDone={async (provider) => { setCreating(false); await reload(); setSelected(provider.id); setNotice({ kind: "success", message: providersText.providerIsReadyNextFetch(provider.name) }); onToast?.("success", providersText.providerCreated); }} />
            )}
            {!creating && current === null && <EmptyHint text={providersText.pickAProviderOnThe} />}
            {!creating && current !== null && (
              <ProviderDetail key={current.id} provider={current} support={support}
                onChanged={async (message) => { await reload(); if (message) setNotice({ kind: "success", message }); }}
                onDeleted={async () => { setSelected(null); await reload(); setNotice({ kind: "success", message: providersText.providerDeleted }); }}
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
        <h4 className="m5-card-title">{providersText.credentialVault}</h4>
        <span className={`m5-badge ${vault.passphrase_state === "locked" || vault.passphrase_state === "uninitialized" ? "m5-badge-warn" : "m5-badge-ok"}`}>
          {{ not_needed: providersText.theSystemCredentialStoreHas, uninitialized: providersText.noPassphraseSetYet, locked: providersText.locked, unlocked: providersText.unlocked }[vault.passphrase_state]}
        </span>
      </div>
      <p className="m5-hint">{vault.backend.label}{commonText.period}{vault.backend.strength}{vault.backend.verified_here ? "" : providersText.honestlyThisBackendHasnT}</p>
      {vault.alternatives.filter((a) => !a.available && a.unavailable_reason !== null).map((a) => (
        <p key={a.id} className="m5-hint">{a.label}{providersText.isnTUsable}{a.unavailable_reason}</p>
      ))}
      {vault.passphrase_state === "uninitialized" && (
        <div className="a5-inline a5-wrap">
          <input className="m5-input a5-grow" type="password" value={passphrase} placeholder={providersText.setAPassphraseForgetIt} autoComplete="new-password" onChange={(e) => setPassphrase(e.target.value)} />
          <button type="button" className="btn btn-primary btn-sm" disabled={busy || passphrase === ""} onClick={() => void act(() => a5Api.vaultInitialize(passphrase))}>{providersText.createTheEncryptedVault}</button>
        </div>
      )}
      {vault.passphrase_state === "locked" && (
        <div className="a5-inline a5-wrap">
          <input className="m5-input a5-grow" type="password" value={passphrase} placeholder={providersText.passphrase} autoComplete="current-password" onChange={(e) => setPassphrase(e.target.value)} />
          <button type="button" className="btn btn-primary btn-sm" disabled={busy || passphrase === ""} onClick={() => void act(() => a5Api.vaultUnlock(passphrase))}>{providersText.unlock}</button>
          <span className="m5-hint">{providersText.whileItSLockedYou}</span>
        </div>
      )}
      {vault.passphrase_state === "unlocked" && (
        <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void act(() => a5Api.vaultLock())}>{providersText.lock}</button>
      )}
    </article>
  );
}

/**
 * A13 的桌面入口。服务端和 CLI 先落了，桌面不接的话，配过 cc-haha
 * 的用户还得开终端——桌面是壳，但壳不能缺一块。预览逐项勾选，
 * 认不出的明说不能导；Key 的值全程不经过界面。
 */
function CcHahaImportCard({ onImported, onNotice }: {
  readonly onImported: (message: string) => Promise<void>;
  readonly onNotice: (notice: UiNotice) => void;
}) {
  const [path, setPath] = useState("");
  const [preview, setPreview] = useState<CcHahaImportPreview | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [includeKeys, setIncludeKeys] = useState(true);
  const [skipped, setSkipped] = useState<readonly { name: string; reason: string }[]>([]);
  const [busy, setBusy] = useState<"preview" | "import" | null>(null);
  const probe = async (): Promise<void> => {
    setBusy("preview");
    setSkipped([]);
    try {
      const next = await a5Api.ccHahaImportPreview(path.trim() || undefined);
      setPreview(next);
      setPicked(new Set(next.candidates.filter((c) => c.importable).map((c) => c.source_id)));
    } catch (cause) { onNotice({ kind: "error", message: m5ErrorMessage(cause) }); }
    finally { setBusy(null); }
  };
  const confirm = async (): Promise<void> => {
    setBusy("import");
    try {
      const result = await a5Api.ccHahaImport({
        ...(path.trim() ? { path: path.trim() } : {}),
        source_ids: [...picked],
        include_keys: includeKeys,
      });
      setSkipped(result.skipped);
      setPreview(null);
      await onImported(providersText.ccImportDone(result.imported.length, result.skipped.length));
    } catch (cause) { onNotice({ kind: "error", message: m5ErrorMessage(cause) }); }
    finally { setBusy(null); }
  };
  return (
    <article className="m5-card">
      <div className="m5-card-head"><h4 className="m5-card-title">{providersText.ccImportTitle}</h4></div>
      <p className="m5-hint">{providersText.ccImportHint}</p>
      <div className="a5-inline a5-wrap">
        <input className="m5-input a5-grow" value={path} placeholder={providersText.ccImportPath}
          aria-label={providersText.ccImportPath} onChange={(e) => setPath(e.target.value)} />
        <button type="button" className="btn btn-secondary btn-sm" disabled={busy !== null} onClick={() => void probe()}>
          {busy === "preview" ? providersText.ccImportPreviewing : providersText.ccImportPreview}
        </button>
      </div>
      {preview !== null && (
        <>
          <p className="m5-hint">{preview.path}</p>
          {preview.notes.map((note) => <p key={note} className="m5-hint">{note}</p>)}
          {preview.candidates.length === 0 ? <p className="m5-muted">{providersText.ccImportNone}</p> : (
            <ul className="m5-list">
              {preview.candidates.map((c) => (
                <li key={c.source_id} className="a5-inline a5-wrap">
                  <label className="a5-inline">
                    <input type="checkbox" disabled={!c.importable || busy !== null} checked={picked.has(c.source_id)}
                      onChange={(e) => setPicked((prev) => {
                        const next = new Set(prev);
                        if (e.target.checked) next.add(c.source_id); else next.delete(c.source_id);
                        return next;
                      })} />
                    <strong>{c.name}</strong>
                  </label>
                  <span className="m5-muted">{c.protocol === null ? (c.protocol_raw ?? providersText.unknown) : PROTOCOL_LABELS[c.protocol]} · {c.base_url ?? providersText.unknown} · {c.models.length}{providersText.models}</span>
                  <span className="m5-badge-row">
                    {c.active && <span className="m5-badge m5-badge-ok">{providersText.ccImportActive}</span>}
                    <span className={`m5-badge ${c.has_key ? "m5-badge-ok" : "m5-badge-warn"}`}>{c.has_key ? providersText.ccImportHasKey : providersText.ccImportNoKey}</span>
                    {!c.importable && <span className="m5-badge m5-badge-warn">{providersText.ccImportNotImportable}</span>}
                  </span>
                  {c.notes.map((note) => <p key={note} className="m5-hint">{note}</p>)}
                </li>
              ))}
            </ul>
          )}
          {preview.candidates.some((c) => c.importable) && (
            <div className="a5-inline a5-wrap">
              <label className="a5-inline">
                <input type="checkbox" checked={includeKeys} onChange={(e) => setIncludeKeys(e.target.checked)} />
                {providersText.ccImportIncludeKeys}
              </label>
              <button type="button" className="btn btn-primary btn-sm" disabled={busy !== null || picked.size === 0} onClick={() => void confirm()}>
                {busy === "import" ? providersText.ccImporting : providersText.ccImportConfirm(picked.size)}
              </button>
            </div>
          )}
        </>
      )}
      {skipped.map((item) => <p key={item.name} className="m5-hint">{providersText.ccImportSkipped(item.name, item.reason)}</p>)}
    </article>
  );
}

const PRESETS = lazy(() => ([
  { name: providersText.miniMaxChina, protocol: "openai_compat", base_url: "https://api.minimaxi.com/v1", note: providersText.catalogReallyFetchedOn2026 },
  { name: providersText.miniMaxAnthropicCompatible, protocol: "anthropic_compat", base_url: "https://api.minimaxi.com/anthropic", note: providersText.thisIsTheRouteClaude },
  { name: "DeepSeek", protocol: "openai_compat", base_url: "https://api.deepseek.com/v1", note: providersText.addressFromTheOfficialDocumentation },
  { name: providersText.localOpenAICompatible, protocol: "local", base_url: "http://127.0.0.1:11434/v1", note: providersText.aLocalServiceLikeOllama },
] as const));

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
      <h4 className="m5-card-title">{providersText.addProvider}</h4>
      <div className="m5-badge-row">
        {PRESETS.map((preset) => (
          <button key={preset.name} type="button" className="btn btn-secondary btn-sm" title={preset.note}
            onClick={() => { setName(preset.name); setProtocol(preset.protocol); setBaseUrl(preset.base_url); setAuthType(preset.protocol === "local" ? "none" : "api_key"); }}>
            {preset.name}
          </button>
        ))}
      </div>
      <p className="m5-hint">{providersText.aPresetOnlyFillsIn}</p>
      <ErrorLine message={error} />
      <div className="m5-form-grid">
        <label className="m5-field"><span className="m5-field-label">{providersText.name}</span>
          <input className="m5-input" value={name} onChange={(e) => setName(e.target.value)} placeholder={providersText.forExampleMiniMaxChina} /></label>
        <label className="m5-field"><span className="m5-field-label">{providersText.protocol}</span>
          <select className="m5-select" value={protocol} onChange={(e) => setProtocol(e.target.value as typeof protocol)}>
            <option value="openai_compat">{providersText.openAICompatible}</option>
            <option value="anthropic_compat">{providersText.anthropicCompatible}</option>
            <option value="local">{providersText.localService}</option>
          </select></label>
        <label className="m5-field m5-field-full"><span className="m5-field-label">Base URL</span>
          <input className="m5-input" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://api.example.com/v1" autoComplete="off" spellCheck={false} /></label>
        <label className="m5-field"><span className="m5-field-label">{providersText.authentication}</span>
          <select className="m5-select" value={authType} onChange={(e) => setAuthType(e.target.value as typeof authType)}>
            <option value="api_key">API Key</option><option value="none">{providersText.notNeeded}</option>
          </select></label>
        {authType === "api_key" && (
          <label className="m5-field"><span className="m5-field-label">{providersText.apiKeyCanComeLater}</span>
            <input className="m5-input" type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} autoComplete="off" /></label>
        )}
      </div>
      <p className="m5-hint">
        {providersText.executorsThisProtocolCanAttach}{fits.length === 0 ? providersText.noneOfThem : fits.map((f) => f.harness).join(commonText.listSep)}{commonText.period}
        {fits.filter((f) => f.blocked_reason !== null).map((f) => providersText.hasnTAllowedCustomProviders(f.harness, f.blocked_reason)).join("")}
      </p>
      <div className="m5-field">
        <span className="m5-field-label">{providersText.appliesToNothingSelectedMeans}</span>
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
        <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel}>{providersText.cancel}</button>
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
          })()}>{providersText.createProvider}</button>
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
      await onChanged(providersText.savedItAppliesNextTurn(pending > 0 ? providersText.theManagedConfigurationOfInstances(pending) : providersText.theConfigurationOfInstancesThat));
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
          <p className="m5-hint">{providersText.anOfficialSubscriptionCanT}</p>
        )}
        <div className="m5-form-grid">
          <label className="m5-field"><span className="m5-field-label">{providersText.name}</span>
            <input className="m5-input" value={form.name} onChange={(e) => set("name", e.target.value)} /></label>
          {!provider.official && (
            <label className="m5-field m5-field-full"><span className="m5-field-label">Base URL <span className="m5-muted">{APPLIES_LABELS["next_run"]}</span></span>
              <input className="m5-input" value={form.base_url} onChange={(e) => set("base_url", e.target.value)} autoComplete="off" spellCheck={false} placeholder={providersText.emptyMeansTheToolS} /></label>
          )}
          <label className="m5-field m5-field-full"><span className="m5-field-label">{providersText.defaultModel}</span>
            <input className="m5-input" value={form.default_model} onChange={(e) => set("default_model", e.target.value)} list={`models-${provider.id}`} autoComplete="off" spellCheck={false} placeholder={providersText.pickFromTheCatalogOr} />
            <datalist id={`models-${provider.id}`}>{provider.models.map((m) => <option key={m.id} value={m.id} />)}</datalist>
          </label>
          {!provider.official && (
            <>
              <label className="m5-field"><span className="m5-field-label">{providersText.proxy}</span>
                <input className="m5-input" value={form.proxy} onChange={(e) => set("proxy", e.target.value)} placeholder="http://127.0.0.1:7890" autoComplete="off" spellCheck={false} /></label>
              <label className="m5-field"><span className="m5-field-label">{providersText.timeoutMs}</span>
                <input className="m5-input" inputMode="numeric" value={form.timeout_ms} onChange={(e) => set("timeout_ms", e.target.value)} /></label>
              <label className="m5-field"><span className="m5-field-label">{providersText.retries}</span>
                <input className="m5-input" inputMode="numeric" value={form.retries} onChange={(e) => set("retries", e.target.value)} /></label>
              <div className="m5-field m5-field-full">
                <span className="m5-field-label">{providersText.appliesToNothingSelectedMeansUnrestricted}</span>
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
                <p className="m5-hint">{providersText.theProxyReallyAppliesOnly}</p>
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
                await onChanged(providersText.keyStoredInTheCredential(result.credential.last4 ?? "", result.running_turns_keep_old_secret > 0 ? providersText.turnsAreRunningAndWill(result.running_turns_keep_old_secret) : ""));
                return true;
              } catch (cause) { setError(m5ErrorMessage(cause)); return false; }
              finally { setBusy(false); }
            }}
            onClear={async () => { await a5Api.clearProviderCredential(provider.id); await onChanged(providersText.keyClearedInstancesThatReference); }}
            onImport={async (path, variable) => {
              setBusy(true);
              try { await a5Api.importProviderCredential(provider.id, { kind: "env_file", path, variable }); await onChanged(providersText.keyImportedFromALocal); return true; }
              catch (cause) { setError(m5ErrorMessage(cause)); return false; }
              finally { setBusy(false); }
            }} />
        )}
      </article>

      <ModelCatalogEditor provider={provider} onChanged={onChanged} onNotice={onNotice} />

      {!provider.official && (
        <article className="m5-card">
          <h4 className="m5-card-title">{providersText.deleteThisProvider}</h4>
          {confirmDelete === null ? (
            <button type="button" className="btn btn-sm m5-btn-danger" disabled={busy}
              onClick={() => void (async () => {
                try {
                  const impact = await a5Api.providerImpact(provider.id);
                  setConfirmDelete(impact.instances.length > 0
                    ? providersText.instancesStillReferenceItThe(impact.instances.length, impact.instances.map((i) => i.name).join(commonText.listSep))
                    : providersText.noInstanceReferencesItThe);
                } catch (cause) { setError(m5ErrorMessage(cause)); }
              })()}>{providersText.delete}</button>
          ) : (
            <>
              <p className="m5-hint" role="alert">{confirmDelete}</p>
              <div className="a5-inline">
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirmDelete(null)}>{providersText.neverMind}</button>
                <button type="button" className="btn btn-sm m5-btn-danger" disabled={busy || provider.instance_count > 0}
                  onClick={() => void (async () => {
                    setBusy(true);
                    try { await a5Api.deleteProvider(provider.id); await onDeleted(); }
                    catch (cause) { setError(m5ErrorMessage(cause)); }
                    finally { setBusy(false); }
                  })()}>{providersText.reallyDelete}</button>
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
        <h4 className="m5-card-title">{providersText.modelCatalog}</h4>
        <span className="m5-muted">{provider.models_fetched_at === null ? providersText.neverFetched : providersText.fetched(timeAgo(provider.models_fetched_at))}</span>
      </div>
      <ErrorLine message={error} />
      {!provider.official && provider.base_url !== null && (
        confirmFetch ? (
          <div className="a5-inline a5-wrap">
            <span className="m5-hint">{providersText.thisSendsOneRequestTo}{provider.base_url}{providersText.modelsWithTheKeyIt}</span>
            <button type="button" className="btn btn-primary btn-sm" disabled={busy}
              onClick={() => void (async () => {
                setBusy(true); setConfirmFetch(false); setError(null);
                try {
                  const result = await a5Api.fetchProviderModels(provider.id);
                  await onChanged(providersText.fetchedModels(result.fetched, result.note));
                } catch (cause) {
                  setError(providersText.aCatalogThatWonT(m5ErrorMessage(cause)));
                } finally { setBusy(false); }
              })()}>{providersText.sendTheRequest}</button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirmFetch(false)}>{providersText.neverMind}</button>
          </div>
        ) : (
          <button type="button" className="btn btn-secondary btn-sm a5-self-start" disabled={busy} onClick={() => setConfirmFetch(true)}>
            {providersText.fetchTheModelCatalogSends}
          </button>
        )
      )}
      {provider.official && <p className="m5-hint">{providersText.officialSubscriptionsHaveNoCatalog}</p>}
      {provider.models.length === 0
        ? <EmptyHint text={providersText.theCatalogIsEmptyEmpty} />
        : (
          <div className="m5-table-wrap"><table className="m5-table">
            <thead><tr><th>{providersText.model}</th><th>{providersText.source}</th><th>{providersText.context}</th><th>{providersText.output}</th><th>{providersText.multimodal}</th><th /></tr></thead>
            <tbody>
              {provider.models.map((model) => (
                <tr key={model.id}>
                  <td><strong>{model.id}</strong>{provider.default_model === model.id && <span className="m5-badge m5-badge-accent">{providersText.default}</span>}{model.label !== model.id && <div className="m5-muted">{model.label}</div>}</td>
                  <td><span className={`m5-badge ${model.source === "user_entered" ? "m5-badge-warn" : "m5-badge-muted"}`}>{MODEL_SOURCE_LABELS[model.source]}</span></td>
                  <td>{formatTokens(model.context_tokens)}</td>
                  <td>{formatTokens(model.max_output_tokens)}</td>
                  <td>{model.multimodal === null ? providersText.unknown : model.multimodal ? providersText.yes : providersText.no}</td>
                  <td className="a5-inline">
                    {provider.default_model !== model.id && (
                      <button type="button" className="btn btn-ghost btn-sm" disabled={busy}
                        onClick={() => void (async () => { await a5Api.patchProvider(provider.id, { default_model: model.id }); await onChanged(providersText.defaultModelSetToIt(model.id)); })()}>{providersText.makeDefault}</button>
                    )}
                    <button type="button" className="btn btn-ghost btn-sm" disabled={busy} aria-label={providersText.remove(model.id)}
                      onClick={() => void saveModels(provider.models.filter((m) => m.id !== model.id), providersText.removedFromTheCatalogSessions(model.id))}>{providersText.remove2}</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      <div className="m5-form-grid">
        <label className="m5-field"><span className="m5-field-label">{providersText.handEnteredModelId}</span>
          <input className="m5-input" value={draft.id} onChange={(e) => setDraft({ ...draft, id: e.target.value })} placeholder={providersText.forExampleGpt6Luna} autoComplete="off" spellCheck={false} /></label>
        <label className="m5-field"><span className="m5-field-label">{providersText.displayNameOptional}</span>
          <input className="m5-input" value={draft.label} onChange={(e) => setDraft({ ...draft, label: e.target.value })} /></label>
        <label className="m5-field"><span className="m5-field-label">{providersText.contextTokensLeaveEmptyIf}</span>
          <input className="m5-input" inputMode="numeric" value={draft.context} onChange={(e) => setDraft({ ...draft, context: e.target.value })} placeholder="512000" /></label>
        <label className="m5-field"><span className="m5-field-label">{providersText.outputCap}</span>
          <input className="m5-input" inputMode="numeric" value={draft.output} onChange={(e) => setDraft({ ...draft, output: e.target.value })} /></label>
        <label className="m5-field"><span className="m5-field-label">{providersText.multimodal}</span>
          <select className="m5-select" value={draft.multimodal} onChange={(e) => setDraft({ ...draft, multimodal: e.target.value })}>
            <option value="">{providersText.unknown2}</option><option value="yes">{providersText.yes}</option><option value="no">{providersText.no}</option>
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
          }], providersText.isInTheCatalogMarked(id));
          setDraft({ id: "", label: "", context: "", output: "", multimodal: "" });
          onNotice({ kind: "info", message: providersText.aHandEnteredModelDoesn });
        })()}>{providersText.addToCatalog}</button>
    </article>
  );
}
