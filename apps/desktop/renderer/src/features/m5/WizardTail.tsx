/**
 * A21 向导后两步：第 3 步供应商与默认实例，第 4 步首个真实会话。
 * 前两步只扫描和如实推荐，不联网不写配置；这两步是真写，所以可跳过、
 * 错误原样摆出来、供应商建好但实例挂了不让你重填 Key。
 * 官方订阅不在这里登，输密码永远是用户自己的。向导建会话但不发消息，
 * 不替任何人花一次调用。
 */
import { useCallback, useEffect, useState } from "react";
import { sessionViewSchema, type ExecutorInstanceView, type ProviderView, type SessionView } from "@nexuscore/contracts";
import { deskText as t } from "../desk/strings.js";
import { a5Api } from "./a5Api.js";
import { m5ErrorMessage } from "./api.js";
import type { OnboardingItem } from "./logic.js";
import { ErrorLine } from "./ui.js";

type Protocol = "openai_compat" | "anthropic_compat" | "local";
interface Support { harness: string; protocols: string[]; blocked_reason: string | null }

export function WizardTail({ step, installed, onStep, onSession, onSkip }: {
  step: 3 | 4;
  installed: readonly OnboardingItem[];
  onStep: (step: 3 | 4) => void;
  onSession: (session: SessionView) => void;
  onSkip: () => void;
}) {
  const [instances, setInstances] = useState<ExecutorInstanceView[]>([]);
  const [defaultId, setDefaultId] = useState<string | null>(null);
  const [support, setSupport] = useState<Support[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [pendingProvider, setPendingProvider] = useState<ProviderView | null>(null);
  const [form, setForm] = useState({ name: "", protocol: "openai_compat" as Protocol, baseUrl: "",
    apiKey: "", model: "", harness: "", instanceName: "" });
  const [title, setTitle] = useState("");
  const [workspace, setWorkspace] = useState("");

  const reload = useCallback(async () => {
    try {
      const [list, defaults, declared] = await Promise.all([
        a5Api.listInstances(), a5Api.globalDefaults(), a5Api.providerSupport().catch(() => ({ harnesses: [] })),
      ]);
      setInstances(list); setDefaultId(defaults.default_instance_id);
      setSupport(declared.harnesses as unknown as Support[]); setError(null);
    } catch (cause) { setError(`${t.wizard.loadFailed} ${m5ErrorMessage(cause)}`); }
    finally { setLoaded(true); }
  }, []);
  useEffect(() => { void reload(); }, [reload]);

  const chosen = instances.find((i) => i.id === defaultId) ?? null;
  const wanted = form.protocol === "local" ? "openai_compat" : form.protocol;
  // 只给已装、且声明支持这个协议的家建实例；声明没读到就退回已装清单，
  // 服务端还会再拦一次并把原因原样给回来。
  const fits = installed.filter((item) => support.length === 0
    || support.some((s) => s.harness === item.harness_id && s.protocols.includes(wanted) && !s.blocked_reason));
  const blocked = support.filter((s) => s.blocked_reason
    && installed.some((i) => i.harness_id === s.harness) && s.protocols.includes(wanted));
  const harness = fits.some((i) => i.harness_id === form.harness) ? form.harness : fits[0]?.harness_id ?? "";
  const chosenItem = chosen ? installed.find((i) => i.harness_id === chosen.harness) : undefined;

  const act = async (fn: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await fn(); } catch (cause) { setError(m5ErrorMessage(cause)); }
    finally { setBusy(false); }
  };

  if (step === 4) {
    return (
      <div className="m5-ob-body" data-testid="wizard-step4">
        <div className="m5-section-head"><h3 className="m5-section-title">{t.wizard.firstHeading}</h3></div>
        <p className="m5-hint">{t.wizard.firstSub}</p>
        <ErrorLine message={error} />
        {!loaded ? <p className="m5-muted" role="status">…</p> : chosen === null ? (
          <>
            <p className="m5-warn-text">{t.wizard.noInstanceYet}</p>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => onStep(3)}>{t.wizard.back}</button>
          </>
        ) : (
          <>
            <p className="m5-text">{t.wizard.chosenInstance(chosen.name, chosen.harness)}
              {chosen.defaults.model ? ` · ${chosen.defaults.model}` : ""}</p>
            {chosenItem !== undefined && !chosenItem.recommended && (
              <p className="m5-warn-text">{t.wizard.unverifiedNote} ({chosenItem.verificationLabel})</p>
            )}
            <div className="m5-form-grid">
              <label className="m5-field"><span className="m5-field-label">{t.wizard.titleLabel}</span>
                <input className="m5-input" value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} /></label>
              <label className="m5-field"><span className="m5-field-label">{t.wizard.workspacePath}</span>
                <input className="m5-input" value={workspace} spellCheck={false} onChange={(e) => setWorkspace(e.target.value)} /></label>
            </div>
            <div className="m5-form-actions">
              <button type="button" className="btn btn-ghost btn-sm" onClick={onSkip}>{t.wizard.skip}</button>
              <button type="button" className="btn btn-primary btn-sm" disabled={busy} data-testid="wizard-create-session"
                onClick={() => void act(async () => {
                  const result = await a5Api.createInstanceSession(chosen.id, {
                    ...(title.trim() ? { title: title.trim() } : {}),
                    workspace_path: workspace.trim() === "" ? null : workspace.trim(),
                  });
                  onSession(sessionViewSchema.parse(result["session"]));
                })}>{busy ? t.wizard.creating : t.wizard.createSession}</button>
            </div>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="m5-ob-body" data-testid="wizard-step3">
      <div className="m5-section-head"><h3 className="m5-section-title">{t.wizard.providerHeading}</h3></div>
      <p className="m5-hint">{t.wizard.providerSub}</p>
      <ErrorLine message={error} />
      {note && <p className="m5-success-text" role="status">{note}</p>}

      <div className="m5-subcard">
        <h4 className="m5-card-title">{t.wizard.existing}</h4>
        {!loaded ? <p className="m5-muted" role="status">…</p>
          : instances.length === 0 ? <p className="m5-muted">{t.wizard.noInstances}</p> : (
          <ul className="m5-bullet-list">
            {instances.map((instance) => (
              <li key={instance.id}>
                <strong>{instance.name}</strong> · {instance.harness}
                {instance.defaults.model ? ` · ${instance.defaults.model}` : ""}
                {instance.id === defaultId
                  ? <> · <span className="m5-tag">{t.wizard.isDefault}</span></>
                  : <> <button type="button" className="btn btn-secondary btn-sm" disabled={busy}
                      onClick={() => void act(async () => {
                        const d = await a5Api.patchGlobalDefaults({ default_instance_id: instance.id });
                        setDefaultId(d.default_instance_id); onStep(4);
                      })}>{t.wizard.useThis}</button></>}
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="m5-subcard">
        <h4 className="m5-card-title">{t.wizard.createProvider}</h4>
        {pendingProvider && <p className="m5-warn-text">{t.wizard.retryInstance} ({pendingProvider.name})</p>}
        <div className="m5-form-grid">
          <label className="m5-field"><span className="m5-field-label">{t.wizard.providerName}</span>
            <input className="m5-input" value={pendingProvider?.name ?? form.name} disabled={pendingProvider !== null}
              onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
          <label className="m5-field"><span className="m5-field-label">{t.wizard.protocol}</span>
            <select className="m5-select" value={form.protocol} disabled={pendingProvider !== null}
              onChange={(e) => setForm({ ...form, protocol: e.target.value as Protocol })}>
              <option value="openai_compat">{t.wizard.openai}</option>
              <option value="anthropic_compat">{t.wizard.anthropic}</option>
              <option value="local">{t.wizard.local}</option>
            </select></label>
          <label className="m5-field m5-field-full"><span className="m5-field-label">{t.wizard.baseUrl}</span>
            <input className="m5-input" value={form.baseUrl} disabled={pendingProvider !== null} spellCheck={false}
              placeholder="https://api.example.com/v1" onChange={(e) => setForm({ ...form, baseUrl: e.target.value })} /></label>
          {form.protocol !== "local" && pendingProvider === null && (
            <label className="m5-field"><span className="m5-field-label">{t.wizard.apiKey}</span>
              <input className="m5-input" type="password" autoComplete="off" value={form.apiKey}
                onChange={(e) => setForm({ ...form, apiKey: e.target.value })} /></label>
          )}
          <label className="m5-field"><span className="m5-field-label">{t.wizard.defaultModel}</span>
            <input className="m5-input" value={form.model} onChange={(e) => setForm({ ...form, model: e.target.value })} /></label>
          <label className="m5-field"><span className="m5-field-label">{t.wizard.harnessForInstance}</span>
            <select className="m5-select" value={harness} onChange={(e) => setForm({ ...form, harness: e.target.value })}>
              {fits.map((i) => <option key={i.harness_id} value={i.harness_id}>{i.name} · {i.verificationLabel}</option>)}
            </select></label>
          <label className="m5-field"><span className="m5-field-label">{t.wizard.instanceName}</span>
            <input className="m5-input" value={form.instanceName}
              placeholder={harness ? `${harness} · ${form.name || t.wizard.createProvider}` : ""}
              onChange={(e) => setForm({ ...form, instanceName: e.target.value })} /></label>
        </div>
        {fits.length === 0 && <p className="m5-warn-text">{t.wizard.noHarnessFits}</p>}
        {blocked.map((s) => <p key={s.harness} className="m5-hint">{t.wizard.blockedHarness(s.harness, s.blocked_reason ?? "")}</p>)}
        <div className="m5-form-actions">
          <button type="button" className="btn btn-primary btn-sm" data-testid="wizard-create-instance"
            disabled={busy || harness === "" || (pendingProvider === null && form.name.trim() === "")}
            onClick={() => void act(async () => {
              let provider = pendingProvider;
              if (provider === null) {
                const key = form.protocol === "local" ? "" : form.apiKey.trim();
                provider = await a5Api.createProvider({
                  name: form.name.trim(), protocol: form.protocol,
                  base_url: form.baseUrl.trim() === "" ? null : form.baseUrl.trim(),
                  auth_type: form.protocol === "local" ? "none" : "api_key",
                  ...(key ? { api_key: key } : {}),
                  ...(form.model.trim() ? { default_model: form.model.trim() } : {}),
                });
                setForm((f) => ({ ...f, apiKey: "" }));
                setPendingProvider(provider);
              }
              const instance = await a5Api.createInstance({
                name: form.instanceName.trim() || `${harness} · ${provider.name}`,
                harness, provider_id: provider.id,
                ...(form.model.trim() ? { defaults: { model: form.model.trim() } } : {}),
              });
              const defaults = await a5Api.patchGlobalDefaults({ default_instance_id: instance.id });
              setInstances((list) => [...list, instance]);
              setDefaultId(defaults.default_instance_id);
              setPendingProvider(null); setNote(t.wizard.createdNote);
              onStep(4);
            })}>{busy ? t.wizard.creating : t.wizard.createBoth}</button>
        </div>
      </div>
      <p className="m5-hint">{t.wizard.loginNote}</p>
      <div className="m5-form-actions">
        <button type="button" className="btn btn-ghost btn-sm" onClick={onSkip}>{t.wizard.skip}</button>
        {chosen !== null && (
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => onStep(4)}>{t.wizard.next}</button>
        )}
      </div>
    </div>
  );
}
