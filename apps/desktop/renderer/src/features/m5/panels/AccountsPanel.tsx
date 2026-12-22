import { useCallback, useEffect, useState } from "react";
import type {
  ExecutorInstanceView,
  GlobalDefaults,
  HarnessDescriptor,
  QuotaPoolView,
  SubscriptionAccountView,
  SubscriptionQuotaWindow,
} from "@nexuscore/contracts";
import { a5Api } from "../a5Api.js";
import { m5ErrorMessage } from "../api.js";
import type { M5ToastFn } from "../strings.js";
import { EmptyHint, ErrorLine, Notice, type UiNotice } from "../ui.js";
import { accountsText } from "./AccountsPanel.strings.js";
import { commonText } from "../../../i18n/common.js";
import { lazy } from "../../../i18n/locale.js";

/**
 * 订阅账号、额度池和全局默认（A5）。
 * 账号是数据供给不是账本：这里记窗口、总量、重置和来源，消耗怎么记归 B2/B3。
 * 数字哪来的必须标——官方读到的、手填的、不知道的，界面上是三种话。
 */

const WINDOW_LABELS: Record<string, string> = lazy(() => ({
  five_hours: accountsText.fiveHours, day: accountsText.day, week: accountsText.week, month: accountsText.month, custom: accountsText.custom,
}));
const SOURCE_LABELS: Record<string, string> = lazy(() => ({
  official: accountsText.officialApi, user_entered: accountsText.handEntered, unknown: accountsText.unknown,
}));

export function AccountsPanel({ refreshNonce = 0 }: { readonly refreshNonce?: number; readonly onToast?: M5ToastFn | undefined }) {
  const [accounts, setAccounts] = useState<SubscriptionAccountView[]>([]);
  const [pools, setPools] = useState<QuotaPoolView[]>([]);
  const [harnesses, setHarnesses] = useState<HarnessDescriptor[]>([]);
  const [instances, setInstances] = useState<ExecutorInstanceView[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<UiNotice | null>(null);
  const [busy, setBusy] = useState(false);
  const [poolName, setPoolName] = useState("");
  const [draft, setDraft] = useState({ name: "", harness: "", plan: "", hint: "", pool: "" });
  const [windowDraft, setWindowDraft] = useState<Record<string, { kind: string; unit: string; limit: string; used: string; resets: string }>>({});

  const reload = useCallback(async () => {
    try {
      const [a, p, h, i] = await Promise.all([a5Api.listAccounts(), a5Api.listQuotaPools(), a5Api.listHarnesses(), a5Api.listInstances()]);
      setAccounts(a); setPools(p); setHarnesses(h.filter((x) => x.kind !== "simulated")); setInstances(i);
      setDraft((v) => (v.harness === "" ? { ...v, harness: h.find((x) => x.kind !== "simulated")?.id ?? "" } : v));
    } catch (cause) { setError(m5ErrorMessage(cause)); }
  }, []);
  useEffect(() => { void reload(); }, [reload, refreshNonce]);

  const act = async (run: () => Promise<unknown>, message: string): Promise<void> => {
    setBusy(true); setError(null);
    try { await run(); await reload(); setNotice({ kind: "success", message }); }
    catch (cause) { setError(m5ErrorMessage(cause)); }
    finally { setBusy(false); }
  };

  return (
    <section className="m5-panel" aria-label={accountsText.subscriptionAccountsQuotaPools}>
      <div className="m5-panel-head"><div>
        <h3 className="m5-panel-title">{accountsText.subscriptionAccountsQuotaPools}</h3>
        <p className="m5-hint">{accountsText.whenSeveralInstancesShareOne}</p>
      </div></div>
      <Notice notice={notice} onDismiss={() => setNotice(null)} />
      <ErrorLine message={error} />

      <article className="m5-card">
        <h4 className="m5-card-title">{accountsText.quotaPools}</h4>
        {pools.length === 0 && <EmptyHint text={accountsText.noPoolsYetCreateOne} />}
        <ul className="m5-list">
          {pools.map((pool) => (
            <li key={pool.id} className="m5-item">
              <div className="m5-item-head"><strong>{pool.name}</strong>
                <span className="m5-muted">{pool.account_ids.length}{accountsText.accounts}{pool.instance_ids.length}{accountsText.instancesAttachedDirectly}</span>
                <button type="button" className="btn btn-ghost btn-sm" disabled={busy}
                  onClick={() => void act(() => a5Api.deleteQuotaPool(pool.id), accountsText.poolDeletedTheAccountsAnd)}>{accountsText.delete}</button>
              </div>
              {pool.note !== null && <p className="m5-hint">{pool.note}</p>}
            </li>
          ))}
        </ul>
        <div className="a5-inline a5-wrap">
          <input className="m5-input a5-grow" value={poolName} placeholder={accountsText.poolNameLikeChatGPTPlus} onChange={(e) => setPoolName(e.target.value)} />
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy || poolName.trim() === ""}
            onClick={() => void act(async () => { await a5Api.createQuotaPool(poolName.trim()); setPoolName(""); }, accountsText.poolCreated)}>{accountsText.createPool}</button>
        </div>
      </article>

      <article className="m5-card">
        <h4 className="m5-card-title">{accountsText.subscriptionAccounts}</h4>
        {accounts.length === 0 && <EmptyHint text={accountsText.noAccountRecordsYetA} />}
        <div className="a5-stack">
          {accounts.map((account) => {
            const w = windowDraft[account.id] ?? { kind: "five_hours", unit: "percent", limit: "", used: "", resets: "" };
            const setW = (patch: Partial<typeof w>): void => setWindowDraft((v) => ({ ...v, [account.id]: { ...w, ...patch } }));
            return (
              <div key={account.id} className="m5-subcard">
                <div className="m5-card-head">
                  <strong>{account.name}</strong>
                  <span className="m5-muted">{account.harness}{account.plan ? ` · ${account.plan}` : ""}{account.account_hint ? ` · ${account.account_hint}` : ""}</span>
                  <span className="m5-badge m5-badge-muted">{account.instance_ids.length}{accountsText.instances}</span>
                  <button type="button" className="btn btn-ghost btn-sm" disabled={busy}
                    onClick={() => void act(() => a5Api.deleteAccount(account.id), accountsText.accountRecordDeletedTheOfficial)}>{accountsText.delete}</button>
                </div>
                <label className="m5-field"><span className="m5-field-label">{accountsText.quotaPools}</span>
                  <select className="m5-select" value={account.quota_pool_id ?? ""}
                    onChange={(e) => void act(() => a5Api.patchAccount(account.id, { quota_pool_id: e.target.value === "" ? null : e.target.value }), accountsText.theAccountSPoolIs)}>
                    <option value="">{accountsText.noPool}</option>
                    {pools.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select></label>
                {account.windows.length === 0
                  ? <p className="m5-hint">{accountsText.noQuotaWindowRecordedFor}</p>
                  : (
                    <div className="m5-table-wrap"><table className="m5-table">
                      <thead><tr><th>{accountsText.window}</th><th>{accountsText.total}</th><th>{accountsText.observedUse}</th><th>{accountsText.reset}</th><th>{accountsText.source}</th><th /></tr></thead>
                      <tbody>{account.windows.map((window, index) => (
                        <tr key={index}>
                          <td>{WINDOW_LABELS[window.kind]}{window.kind === "custom" && window.custom_minutes !== null ? accountsText.minutes(window.custom_minutes) : ""}</td>
                          <td>{window.limit === null ? accountsText.unknown : `${window.limit} ${window.unit}`}</td>
                          <td>{window.observed_used === null ? "—" : `${window.observed_used}${window.observed_at ? `${commonText.openParen}${new Date(window.observed_at).toLocaleString()}${commonText.closeParen}` : ""}`}</td>
                          <td>{window.resets_at === null ? accountsText.unknown : new Date(window.resets_at).toLocaleString()}</td>
                          <td><span className={`m5-badge ${window.source === "official" ? "m5-badge-ok" : "m5-badge-warn"}`}>{SOURCE_LABELS[window.source]}</span></td>
                          <td><button type="button" className="btn btn-ghost btn-sm" disabled={busy}
                            onClick={() => void act(() => a5Api.patchAccount(account.id, { windows: account.windows.filter((_, i) => i !== index) }), accountsText.windowRemoved)}>{accountsText.remove}</button></td>
                        </tr>
                      ))}</tbody>
                    </table></div>
                  )}
                <div className="m5-form-grid">
                  <label className="m5-field"><span className="m5-field-label">{accountsText.window}</span>
                    <select className="m5-select" value={w.kind} onChange={(e) => setW({ kind: e.target.value })}>
                      {Object.entries(WINDOW_LABELS).filter(([k]) => k !== "custom").map(([k, label]) => <option key={k} value={k}>{label}</option>)}
                    </select></label>
                  <label className="m5-field"><span className="m5-field-label">{accountsText.unit}</span>
                    <select className="m5-select" value={w.unit} onChange={(e) => setW({ unit: e.target.value })}>
                      <option value="percent">{accountsText.percent}</option><option value="tokens">token</option><option value="requests">{accountsText.requests}</option><option value="usd">{accountsText.usDollars}</option><option value="credits">credits</option>
                    </select></label>
                  <label className="m5-field"><span className="m5-field-label">{accountsText.totalLeaveEmptyIfYou}</span>
                    <input className="m5-input" inputMode="decimal" value={w.limit} onChange={(e) => setW({ limit: e.target.value })} /></label>
                  <label className="m5-field"><span className="m5-field-label">{accountsText.usedSoFar}</span>
                    <input className="m5-input" inputMode="decimal" value={w.used} onChange={(e) => setW({ used: e.target.value })} /></label>
                  <label className="m5-field"><span className="m5-field-label">{accountsText.resetTime}</span>
                    <input className="m5-input" type="datetime-local" value={w.resets} onChange={(e) => setW({ resets: e.target.value })} /></label>
                </div>
                <button type="button" className="btn btn-secondary btn-sm a5-self-start" disabled={busy}
                  onClick={() => void act(() => {
                    const window: SubscriptionQuotaWindow = {
                      kind: w.kind as SubscriptionQuotaWindow["kind"], custom_minutes: null,
                      unit: w.unit as SubscriptionQuotaWindow["unit"],
                      limit: w.limit.trim() === "" ? null : Number(w.limit),
                      observed_used: w.used.trim() === "" ? null : Number(w.used),
                      observed_at: w.used.trim() === "" ? null : new Date().toISOString(),
                      resets_at: w.resets === "" ? null : new Date(w.resets).toISOString(),
                      source: "user_entered", note: null,
                    };
                    return a5Api.patchAccount(account.id, { windows: [...account.windows, window] });
                  }, accountsText.windowRecordedMarkedHandEntered)}>{accountsText.addWindow}</button>
                <p className="m5-hint">{accountsText.instancesOnThisAccount}{account.instance_ids.length === 0 ? accountsText.noneYetAttachThemOn : account.instance_ids.map((id) => instances.find((i) => i.id === id)?.name ?? id).join(commonText.listSep)}</p>
              </div>
            );
          })}
        </div>
        <div className="m5-form-grid">
          <label className="m5-field"><span className="m5-field-label">{accountsText.accountName}</span>
            <input className="m5-input" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder={accountsText.forExampleMyChatGPTPlus} /></label>
          <label className="m5-field"><span className="m5-field-label">{accountsText.executor}</span>
            <select className="m5-select" value={draft.harness} onChange={(e) => setDraft({ ...draft, harness: e.target.value })}>
              {harnesses.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}
            </select></label>
          <label className="m5-field"><span className="m5-field-label">{accountsText.planOptional}</span>
            <input className="m5-input" value={draft.plan} onChange={(e) => setDraft({ ...draft, plan: e.target.value })} /></label>
          <label className="m5-field"><span className="m5-field-label">{accountsText.yourOwnIdentifierOptional}</span>
            <input className="m5-input" value={draft.hint} onChange={(e) => setDraft({ ...draft, hint: e.target.value })} placeholder={accountsText.anEmailPrefixOrThe} /></label>
          <label className="m5-field"><span className="m5-field-label">{accountsText.quotaPools}</span>
            <select className="m5-select" value={draft.pool} onChange={(e) => setDraft({ ...draft, pool: e.target.value })}>
              <option value="">{accountsText.noPool}</option>{pools.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select></label>
        </div>
        <button type="button" className="btn btn-primary btn-sm a5-self-start" disabled={busy || draft.name.trim() === "" || draft.harness === ""}
          onClick={() => void act(async () => {
            await a5Api.createAccount({
              name: draft.name.trim(), harness: draft.harness,
              plan: draft.plan.trim() === "" ? null : draft.plan.trim(),
              account_hint: draft.hint.trim() === "" ? null : draft.hint.trim(),
              quota_pool_id: draft.pool === "" ? null : draft.pool,
            });
            setDraft((prev) => ({ ...prev, name: "", plan: "", hint: "" }));
          }, accountsText.accountRecordedHeadToThe)}>{accountsText.recordAnAccount}</button>
      </article>
    </section>
  );
}

export function DefaultsPanel({ refreshNonce = 0 }: { readonly refreshNonce?: number }) {
  const [defaults, setDefaults] = useState<GlobalDefaults | null>(null);
  const [instances, setInstances] = useState<ExecutorInstanceView[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<UiNotice | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    Promise.all([a5Api.globalDefaults(), a5Api.listInstances()])
      .then(([d, i]) => { if (alive) { setDefaults(d); setInstances(i); } })
      .catch((c: unknown) => { if (alive) setError(m5ErrorMessage(c)); });
    return () => { alive = false; };
  }, [refreshNonce]);

  const save = async (patch: Partial<GlobalDefaults>, message: string): Promise<void> => {
    setBusy(true); setError(null);
    try { setDefaults(await a5Api.patchGlobalDefaults(patch)); setNotice({ kind: "success", message }); }
    catch (cause) { setError(m5ErrorMessage(cause)); }
    finally { setBusy(false); }
  };

  return (
    <section className="m5-panel" aria-label={accountsText.globalDefaults}>
      <div className="m5-panel-head"><div>
        <h3 className="m5-panel-title">{accountsText.globalDefaults}</h3>
        <p className="m5-hint">{accountsText.onlySettingsThatReallyDo}</p>
      </div></div>
      <Notice notice={notice} onDismiss={() => setNotice(null)} />
      <ErrorLine message={error} />
      {defaults === null ? <p className="m5-muted">{accountsText.reading}</p> : (
        <article className="m5-card">
          <label className="m5-field"><span className="m5-field-label">{accountsText.instancePreselectedForNewSessions}</span>
            <select className="m5-select" value={defaults.default_instance_id ?? ""} disabled={busy}
              onChange={(e) => void save({ default_instance_id: e.target.value === "" ? null : e.target.value }, accountsText.defaultInstanceSavedNewSessions)}>
              <option value="">{accountsText.notSetPickARunnable}</option>
              {instances.filter((i) => i.enabled).map((i) => <option key={i.id} value={i.id}>{i.name}{commonText.openParen}{i.harness}{commonText.closeParen}</option>)}
            </select>
            <span className="m5-hint">{accountsText.ifTheInstanceIsDeleted}</span>
          </label>
          <label className="m5-field"><span className="m5-field-label">{accountsText.managedConfigurationHistoryToKeep}</span>
            <input className="m5-input" type="number" min={1} max={200} defaultValue={defaults.config_history_keep} disabled={busy}
              onBlur={(e) => {
                const value = Number(e.target.value);
                if (Number.isFinite(value) && value !== defaults.config_history_keep) void save({ config_history_keep: value }, accountsText.retentionSavedTheNextConfiguration);
              }} />
            <span className="m5-hint">{accountsText.aConservativeDefaultOf30}</span>
          </label>
          <label className="m5-check">
            <input type="checkbox" checked={defaults.config_history_in_backup} disabled={busy}
              onChange={(e) => void save({ config_history_in_backup: e.target.checked }, accountsText.declarationSaved)} />
            {accountsText.includeConfigurationHistoryInBackups}
          </label>
          <p className="m5-hint">{accountsText.theBackupSideHasnT}</p>
        </article>
      )}
    </section>
  );
}
