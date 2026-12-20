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

/**
 * 订阅账号、额度池和全局默认（A5）。
 * 账号是数据供给不是账本：这里记窗口、总量、重置和来源，消耗怎么记归 B2/B3。
 * 数字哪来的必须标——官方读到的、手填的、不知道的，界面上是三种话。
 */

const WINDOW_LABELS: Record<string, string> = {
  five_hours: "五小时", day: "日", week: "周", month: "月", custom: "自定义",
};
const SOURCE_LABELS: Record<string, string> = {
  official: "官方接口", user_entered: "手填", unknown: "不知道",
};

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
    <section className="m5-panel" aria-label="订阅账号与额度池">
      <div className="m5-panel-head"><div>
        <h3 className="m5-panel-title">订阅账号与额度池</h3>
        <p className="m5-hint">多个实例用同一份订阅时，挂同一个账号和池，预算闸才会统一算。官方额度接口一家都还没接（真登录没跑），所以现在窗口全是手填，界面会一直标手填。</p>
      </div></div>
      <Notice notice={notice} onDismiss={() => setNotice(null)} />
      <ErrorLine message={error} />

      <article className="m5-card">
        <h4 className="m5-card-title">额度池</h4>
        {pools.length === 0 && <EmptyHint text="还没有池。建一个，把共用额度的账号和实例挂进去。" />}
        <ul className="m5-list">
          {pools.map((pool) => (
            <li key={pool.id} className="m5-item">
              <div className="m5-item-head"><strong>{pool.name}</strong>
                <span className="m5-muted">{pool.account_ids.length} 个账号 · {pool.instance_ids.length} 个实例直接挂着</span>
                <button type="button" className="btn btn-ghost btn-sm" disabled={busy}
                  onClick={() => void act(() => a5Api.deleteQuotaPool(pool.id), "池删了。账号和实例还在，只是没池了。")}>删除</button>
              </div>
              {pool.note !== null && <p className="m5-hint">{pool.note}</p>}
            </li>
          ))}
        </ul>
        <div className="a5-inline a5-wrap">
          <input className="m5-input a5-grow" value={poolName} placeholder="池名字，比如 ChatGPT Plus 共用" onChange={(e) => setPoolName(e.target.value)} />
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy || poolName.trim() === ""}
            onClick={() => void act(async () => { await a5Api.createQuotaPool(poolName.trim()); setPoolName(""); }, "池建好了。")}>建池</button>
        </div>
      </article>

      <article className="m5-card">
        <h4 className="m5-card-title">订阅账号</h4>
        {accounts.length === 0 && <EmptyHint text="还没有账号记录。它只是记账对象，不存你的密码，登录态在官方工具自己的目录里。" />}
        <div className="a5-stack">
          {accounts.map((account) => {
            const w = windowDraft[account.id] ?? { kind: "five_hours", unit: "percent", limit: "", used: "", resets: "" };
            const setW = (patch: Partial<typeof w>): void => setWindowDraft((v) => ({ ...v, [account.id]: { ...w, ...patch } }));
            return (
              <div key={account.id} className="m5-subcard">
                <div className="m5-card-head">
                  <strong>{account.name}</strong>
                  <span className="m5-muted">{account.harness}{account.plan ? ` · ${account.plan}` : ""}{account.account_hint ? ` · ${account.account_hint}` : ""}</span>
                  <span className="m5-badge m5-badge-muted">{account.instance_ids.length} 个实例</span>
                  <button type="button" className="btn btn-ghost btn-sm" disabled={busy}
                    onClick={() => void act(() => a5Api.deleteAccount(account.id), "账号记录删了，官方登录态没动。")}>删除</button>
                </div>
                <label className="m5-field"><span className="m5-field-label">额度池</span>
                  <select className="m5-select" value={account.quota_pool_id ?? ""}
                    onChange={(e) => void act(() => a5Api.patchAccount(account.id, { quota_pool_id: e.target.value === "" ? null : e.target.value }), "账号挂池更新了，预算闸下一次预留就按新池算。")}>
                    <option value="">不挂池</option>
                    {pools.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select></label>
                {account.windows.length === 0
                  ? <p className="m5-hint">没记额度窗口。预算闸对这个账号只能记账，编不出上限——它不会替你猜一个。</p>
                  : (
                    <div className="m5-table-wrap"><table className="m5-table">
                      <thead><tr><th>窗口</th><th>总量</th><th>已用观测</th><th>重置</th><th>来源</th><th /></tr></thead>
                      <tbody>{account.windows.map((window, index) => (
                        <tr key={index}>
                          <td>{WINDOW_LABELS[window.kind]}{window.kind === "custom" && window.custom_minutes !== null ? ` ${window.custom_minutes} 分钟` : ""}</td>
                          <td>{window.limit === null ? "不知道" : `${window.limit} ${window.unit}`}</td>
                          <td>{window.observed_used === null ? "—" : `${window.observed_used}${window.observed_at ? `（${new Date(window.observed_at).toLocaleString()}）` : ""}`}</td>
                          <td>{window.resets_at === null ? "不知道" : new Date(window.resets_at).toLocaleString()}</td>
                          <td><span className={`m5-badge ${window.source === "official" ? "m5-badge-ok" : "m5-badge-warn"}`}>{SOURCE_LABELS[window.source]}</span></td>
                          <td><button type="button" className="btn btn-ghost btn-sm" disabled={busy}
                            onClick={() => void act(() => a5Api.patchAccount(account.id, { windows: account.windows.filter((_, i) => i !== index) }), "窗口移除了。")}>移除</button></td>
                        </tr>
                      ))}</tbody>
                    </table></div>
                  )}
                <div className="m5-form-grid">
                  <label className="m5-field"><span className="m5-field-label">窗口</span>
                    <select className="m5-select" value={w.kind} onChange={(e) => setW({ kind: e.target.value })}>
                      {Object.entries(WINDOW_LABELS).filter(([k]) => k !== "custom").map(([k, label]) => <option key={k} value={k}>{label}</option>)}
                    </select></label>
                  <label className="m5-field"><span className="m5-field-label">单位</span>
                    <select className="m5-select" value={w.unit} onChange={(e) => setW({ unit: e.target.value })}>
                      <option value="percent">百分比</option><option value="tokens">token</option><option value="requests">请求数</option><option value="usd">美元</option><option value="credits">credits</option>
                    </select></label>
                  <label className="m5-field"><span className="m5-field-label">总量（不知道就空）</span>
                    <input className="m5-input" inputMode="decimal" value={w.limit} onChange={(e) => setW({ limit: e.target.value })} /></label>
                  <label className="m5-field"><span className="m5-field-label">现在已用</span>
                    <input className="m5-input" inputMode="decimal" value={w.used} onChange={(e) => setW({ used: e.target.value })} /></label>
                  <label className="m5-field"><span className="m5-field-label">重置时间</span>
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
                  }, "窗口记下了，标手填。观测值会过期，账本会看它有多旧。")}>加窗口</button>
                <p className="m5-hint">挂这个账号的实例：{account.instance_ids.length === 0 ? "还没有（去实例页挂）" : account.instance_ids.map((id) => instances.find((i) => i.id === id)?.name ?? id).join("、")}</p>
              </div>
            );
          })}
        </div>
        <div className="m5-form-grid">
          <label className="m5-field"><span className="m5-field-label">账号名字</span>
            <input className="m5-input" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="比如 我的 ChatGPT Plus" /></label>
          <label className="m5-field"><span className="m5-field-label">执行器</span>
            <select className="m5-select" value={draft.harness} onChange={(e) => setDraft({ ...draft, harness: e.target.value })}>
              {harnesses.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}
            </select></label>
          <label className="m5-field"><span className="m5-field-label">套餐（可选）</span>
            <input className="m5-input" value={draft.plan} onChange={(e) => setDraft({ ...draft, plan: e.target.value })} /></label>
          <label className="m5-field"><span className="m5-field-label">你自己给的标识（可选）</span>
            <input className="m5-input" value={draft.hint} onChange={(e) => setDraft({ ...draft, hint: e.target.value })} placeholder="邮箱前缀之类，NexusCore 不从认证文件里挖" /></label>
          <label className="m5-field"><span className="m5-field-label">额度池</span>
            <select className="m5-select" value={draft.pool} onChange={(e) => setDraft({ ...draft, pool: e.target.value })}>
              <option value="">不挂池</option>{pools.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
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
            setDraft({ ...draft, name: "", plan: "", hint: "" });
          }, "账号记下了。去实例页把实例挂到它身上。")}>记一个账号</button>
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
    <section className="m5-panel" aria-label="全局默认">
      <div className="m5-panel-head"><div>
        <h3 className="m5-panel-title">全局默认</h3>
        <p className="m5-hint">这里只有真生效的项。存了没人读的设置是摆设，所以每一项下面都写清谁在读它。</p>
      </div></div>
      <Notice notice={notice} onDismiss={() => setNotice(null)} />
      <ErrorLine message={error} />
      {defaults === null ? <p className="m5-muted">正在读…</p> : (
        <article className="m5-card">
          <label className="m5-field"><span className="m5-field-label">新建会话预选的实例</span>
            <select className="m5-select" value={defaults.default_instance_id ?? ""} disabled={busy}
              onChange={(e) => void save({ default_instance_id: e.target.value === "" ? null : e.target.value }, "默认实例存好了，新建会话会预选它。")}>
              <option value="">不设（按诚实状态挑能跑的真实执行器）</option>
              {instances.filter((i) => i.enabled).map((i) => <option key={i.id} value={i.id}>{i.name}（{i.harness}）</option>)}
            </select>
            <span className="m5-hint">实例被删或禁用后这里自动回到不设，不会预选一个幽灵。</span>
          </label>
          <label className="m5-field"><span className="m5-field-label">受管配置历史保留版数</span>
            <input className="m5-input" type="number" min={1} max={200} defaultValue={defaults.config_history_keep} disabled={busy}
              onBlur={(e) => {
                const value = Number(e.target.value);
                if (Number.isFinite(value) && value !== defaults.config_history_keep) void save({ config_history_keep: value }, "保留版数存好了，下次应用配置时按这个数修剪。");
              }} />
            <span className="m5-hint">保守默认 30 版。历史里永远是遮盖版，没有明文 Key。</span>
          </label>
          <label className="m5-check">
            <input type="checkbox" checked={defaults.config_history_in_backup} disabled={busy}
              onChange={(e) => void save({ config_history_in_backup: e.target.checked }, "声明存好了。")} />
            配置历史进备份（不含秘密）
          </label>
          <p className="m5-hint">这一项备份侧还没接线（C18），现在只是声明。把它摆在这并写清，比让你以为备份已经带上了强。</p>
        </article>
      )}
    </section>
  );
}
