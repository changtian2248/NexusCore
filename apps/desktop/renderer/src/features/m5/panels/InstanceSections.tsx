import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AuthImportPlan,
  AuthProbeView,
  ConnectionTestResult,
  ConnectionTestTier,
  EffectiveConfigView,
  ExecutorInstanceView,
  HarnessAuthMethod,
  LoginAttemptView,
  ManagedConfigPlanView,
  NativeAssetsView,
  NativeImportPlan,
  ProviderView,
} from "@nexuscore/contracts";
import { a5Api } from "../a5Api.js";
import { APPLIES_LABELS } from "../a5Logic.js";
import { CheckRow } from "../a5Ui.js";
import { m5ErrorMessage } from "../api.js";
import { EmptyHint, ErrorLine, type UiNotice } from "../ui.js";

/**
 * 实例详情的各个区：登录、连接测试三档、有效配置、受管配置、原生积累、终端。
 * 每个区自己拉数据，慢的区不挡快的区；错误就地显示，不整页白屏。
 */

type NoticeFn = (notice: UiNotice) => void;

/* ---------------------------------------------------------------- 登录 */

export function LoginSection({ instance, provider, onNotice, onChanged }: {
  readonly instance: ExecutorInstanceView;
  readonly provider: ProviderView;
  readonly onNotice: NoticeFn;
  readonly onChanged: () => Promise<void>;
}) {
  const [probe, setProbe] = useState<AuthProbeView | null>(null);
  const [methods, setMethods] = useState<HarnessAuthMethod[]>([]);
  const [attempt, setAttempt] = useState<LoginAttemptView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [importPath, setImportPath] = useState("");
  const [plan, setPlan] = useState<AuthImportPlan | null>(null);
  const [chosen, setChosen] = useState<string[]>([]);
  const [overwrite, setOverwrite] = useState(false);
  const timer = useRef<number | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [nextProbe, nextMethods] = await Promise.all([a5Api.authProbe(instance.id), a5Api.authMethods(instance.harness)]);
      setProbe(nextProbe); setMethods(nextMethods);
    } catch (cause) { setError(m5ErrorMessage(cause)); }
  }, [instance.id, instance.harness]);
  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => () => { if (timer.current !== null) window.clearInterval(timer.current); }, []);

  if (!provider.official) {
    return (
      <article className="m5-card">
        <h4 className="m5-card-title">认证</h4>
        <p className="m5-hint">{probe?.detail ?? "正在判凭据在不在…"}{probe?.next_step ? ` 下一步：${probe.next_step}` : ""}</p>
      </article>
    );
  }
  const oauth = methods.filter((m) => m.kind === "official_oauth");
  const poll = (id: string): void => {
    if (timer.current !== null) window.clearInterval(timer.current);
    timer.current = window.setInterval(() => {
      void a5Api.loginAttempt(id).then((next) => {
        setAttempt(next);
        if (["succeeded", "failed", "cancelled", "timed_out", "blocked"].includes(next.state)) {
          if (timer.current !== null) window.clearInterval(timer.current);
          void refresh(); void onChanged();
        }
      }).catch(() => undefined);
    }, 1500);
  };

  return (
    <article className="m5-card">
      <div className="m5-card-head">
        <h4 className="m5-card-title">官方登录</h4>
        {probe !== null && (
          <span className={`m5-badge ${probe.state === "logged_in" ? "m5-badge-ok" : probe.state === "unknown" ? "m5-badge-muted" : "m5-badge-warn"}`}>
            {{ logged_in: "有登录态", not_logged_in: "没登录", expired: "过期了", banned: "账号受限", api_key_set: "凭据在", unknown: "判不出来" }[probe.state]}
          </span>
        )}
      </div>
      <ErrorLine message={error} />
      <p className="m5-hint">{probe?.detail ?? "正在探登录态（只判存在，不读值）…"}</p>
      <p className="m5-hint">订阅只走官方工具自己的登录，NexusCore 不提取 token。七家的真账号登录都还没跑过，所以这里不会虚报已登录；登录流程本身没验通的家，按钮下面会写清。</p>
      {oauth.length === 0 && <p className="m5-hint">这家没有登记的官方 OAuth 方式。{methods.map((m) => m.note).join(" ")}</p>}
      {oauth.map((method) => (
        <div key={method.id} className="a5-stack-sm">
          <div className="a5-inline a5-wrap">
            <button type="button" className="btn btn-primary btn-sm" disabled={busy || (attempt !== null && !["succeeded", "failed", "cancelled", "timed_out", "blocked"].includes(attempt.state))}
              onClick={() => void (async () => {
                setBusy(true); setError(null);
                try { const next = await a5Api.startLogin(instance.id, method.id); setAttempt(next); poll(next.id); }
                catch (cause) { setError(m5ErrorMessage(cause)); }
                finally { setBusy(false); }
              })()}>{method.label}</button>
            <span className="m5-muted">命令{method.command_evidence === "probed" ? "探针见过" : "来自官方文档"} · 整个流程{method.flow_evidence === "pending_real_call" ? "还没用真账号跑通过" : "已验"}</span>
          </div>
          <p className="m5-hint">{method.note}</p>
        </div>
      ))}
      {attempt !== null && (
        <div className="m5-subcard">
          <div className="m5-card-head">
            <strong>登录尝试：{{ created: "已创建", launching: "正在拉起", awaiting_user: "等你在浏览器里完成", verifying: "正在确认登录态", succeeded: "成功", failed: "没完成", cancelled: "已取消", timed_out: "超时", blocked: "阻塞（不是你密码错了）" }[attempt.state]}</strong>
            {!["succeeded", "failed", "cancelled", "timed_out", "blocked"].includes(attempt.state) && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => void a5Api.cancelLogin(attempt.id).then(setAttempt)}>取消</button>
            )}
          </div>
          {attempt.urls.map((url) => <p key={url} className="a5-break"><a href={url} target="_blank" rel="noreferrer">{url}</a></p>)}
          {attempt.device_codes.length > 0 && <p>设备码：{attempt.device_codes.map((c) => <code key={c} className="m5-code">{c}</code>)}</p>}
          {attempt.hint !== null && <p className="m5-hint">{attempt.hint}</p>}
          {attempt.output_tail !== "" && <pre className="m5-pre a5-pre">{attempt.output_tail}</pre>}
          {attempt.manual_command !== null && (
            <details><summary>高级：手动方式</summary><pre className="m5-pre a5-pre">{attempt.manual_command}</pre></details>
          )}
        </div>
      )}
      <details>
        <summary>导入我已有的原生配置（只搬官方认证文件）</summary>
        <p className="m5-hint">逐项预览后才搬，内容不读、不进接口。含刷新令牌的文件会点名，备份一律不带它们。</p>
        <div className="a5-inline a5-wrap">
          <input className="m5-input a5-grow" value={importPath} placeholder="原生目录绝对路径，比如 /home/你/.codex" autoComplete="off" spellCheck={false} onChange={(e) => setImportPath(e.target.value)} />
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy || importPath.trim() === ""}
            onClick={() => void (async () => {
              setBusy(true); setError(null);
              try { const next = await a5Api.authImportPlan(instance.id, importPath.trim()); setPlan(next); setChosen(next.files.map((f) => f.relative_path)); }
              catch (cause) { setError(m5ErrorMessage(cause)); }
              finally { setBusy(false); }
            })()}>预览</button>
        </div>
        {plan !== null && (
          <div className="a5-stack-sm">
            {plan.files.length === 0 && <EmptyHint text="那个目录里没有这家的已知认证/配置文件。" />}
            {plan.files.map((file) => (
              <label key={file.relative_path} className="m5-check">
                <input type="checkbox" checked={chosen.includes(file.relative_path)}
                  onChange={(e) => setChosen((v) => e.target.checked ? [...v, file.relative_path] : v.filter((p) => p !== file.relative_path))} />
                <code className="m5-code">{file.relative_path}</code> {file.bytes} 字节
                {file.contains_oauth_refresh && <span className="m5-badge m5-badge-warn">含刷新令牌</span>}
                {file.conflicts_with_existing && <span className="m5-badge m5-badge-warn">实例里已有</span>}
              </label>
            ))}
            {plan.warnings.map((w) => <p key={w} className="m5-hint">{w}</p>)}
            <label className="m5-check"><input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} />覆盖同名文件</label>
            <button type="button" className="btn btn-primary btn-sm a5-self-start" disabled={busy || chosen.length === 0}
              onClick={() => void (async () => {
                setBusy(true);
                try { await a5Api.authImportConfirm(plan.id, chosen, overwrite); setPlan(null); await refresh(); await onChanged(); onNotice({ kind: "success", message: "导入完了。登录态成不成立看上面那条探测，不看这条提示。" }); }
                catch (cause) { setError(m5ErrorMessage(cause)); }
                finally { setBusy(false); }
              })()}>搬勾选的 {chosen.length} 个文件</button>
          </div>
        )}
      </details>
    </article>
  );
}

/* -------------------------------------------------------- 连接测试三档 */

const TIERS: { id: ConnectionTestTier; label: string; blurb: string }[] = [
  { id: "local", label: "1 本地检查", blurb: "装了没有、槽位、默认值合不合法、配置漂移。不发网络请求。" },
  { id: "auth", label: "2 认证检查", blurb: "登录态或 Key 在不在。不花钱，但上游认不认它不知道。" },
  { id: "real_call", label: "3 真实调用", blurb: "真发一次最小调用，会花一小笔额度，结果进账本。只有这一档能证明能跑。" },
];

export function ConnectionTestSection({ instance }: { readonly instance: ExecutorInstanceView }) {
  const [results, setResults] = useState<Partial<Record<ConnectionTestTier, ConnectionTestResult>>>({});
  const [busy, setBusy] = useState<ConnectionTestTier | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async (tier: ConnectionTestTier, confirm = false): Promise<void> => {
    setBusy(tier); setError(null);
    try {
      const result = await a5Api.connectionTest(instance.id, tier, confirm);
      setResults((v) => ({ ...v, [tier]: result }));
    } catch (cause) { setError(m5ErrorMessage(cause)); }
    finally { setBusy(null); }
  };

  return (
    <article className="m5-card">
      <h4 className="m5-card-title">连接测试</h4>
      <p className="m5-hint">三档分开报。本地通过不等于能跑，认证在不等于上游认——只有真实调用回了话，才算这条链路通。</p>
      <ErrorLine message={error} />
      {TIERS.map((tier) => {
        const result = results[tier.id];
        return (
          <div key={tier.id} className="m5-subcard">
            <div className="m5-card-head">
              <strong>{tier.label}</strong>
              {result !== undefined && (
                <span className={`m5-badge ${{ pass: "m5-badge-ok", fail: "m5-badge-bad", warn: "m5-badge-warn", blocked: "m5-badge-warn", needs_confirmation: "m5-badge-muted" }[result.verdict]}`}>
                  {{ pass: "这一档通过", fail: "这一档没过", warn: "有要注意的", blocked: "阻塞", needs_confirmation: "还没跑 · 等你确认" }[result.verdict]}
                </span>
              )}
              <button type="button" className="btn btn-secondary btn-sm" disabled={busy !== null} data-testid={`connection-test-${tier.id}`}
                onClick={() => void run(tier.id)}>
                {busy === tier.id ? "跑着…" : tier.id === "real_call" ? "看费用说明" : "跑这一档"}
              </button>
            </div>
            <p className="m5-hint">{tier.blurb}</p>
            {result !== undefined && (
              <>
                <p className="m5-text">{result.summary}</p>
                {result.cost_note !== null && <p className="m5-hint">{result.cost_note}</p>}
                {result.verdict === "needs_confirmation" && (
                  <button type="button" className="btn btn-primary btn-sm" disabled={busy !== null} data-testid="connection-test-real-confirm"
                    onClick={() => void run("real_call", true)}>
                    {busy === "real_call" ? "模型在回…" : "确认花一小笔额度，真跑一次"}
                  </button>
                )}
                <ul className="a5-checks">
                  {result.checks.map((check) => <CheckRow key={check.id} state={check.state} label={check.label} detail={check.detail} nextStep={check.next_step} />)}
                </ul>
                {result.real_call !== null && (
                  <dl className="m5-kv">
                    <div><dt>模型</dt><dd>{result.real_call.model_requested ?? "工具默认"}</dd></div>
                    <div><dt>用量</dt><dd>{result.real_call.usage === null ? "上游没回 usage（记未知，不记零）" : `输入 ${result.real_call.usage.input_tokens ?? "?"} · 输出 ${result.real_call.usage.output_tokens ?? "?"} · 总 ${result.real_call.usage.total_tokens ?? "?"}`}</dd></div>
                    <div><dt>耗时</dt><dd>{(result.real_call.elapsed_ms / 1000).toFixed(1)} 秒</dd></div>
                    <div><dt>账本收据</dt><dd><code className="m5-code">{result.real_call.budget_receipt_id}</code></dd></div>
                    <div><dt>测试会话</dt><dd><code className="m5-code">{result.real_call.session_id}</code>（留着，去会话列表能看原始事件）</dd></div>
                  </dl>
                )}
              </>
            )}
          </div>
        );
      })}
    </article>
  );
}

/* ------------------------------------------------------------ 有效配置 */

export function EffectiveConfigSection({ instance, nonce }: { readonly instance: ExecutorInstanceView; readonly nonce: number }) {
  const [view, setView] = useState<EffectiveConfigView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [terminal, setTerminal] = useState<string | null>(null);
  const [terminalNotes, setTerminalNotes] = useState<string[]>([]);
  useEffect(() => {
    let alive = true;
    a5Api.effectiveConfig(instance.id).then((next) => { if (alive) setView(next); }).catch((c: unknown) => { if (alive) setError(m5ErrorMessage(c)); });
    return () => { alive = false; };
  }, [instance.id, nonce]);
  return (
    <article className="m5-card">
      <h4 className="m5-card-title">当前有效配置</h4>
      <ErrorLine message={error} />
      {view === null ? <p className="m5-muted">正在算…</p> : (
        <>
          <div className="m5-table-wrap"><table className="m5-table">
            <thead><tr><th>项</th><th>有效值</th><th>来自</th><th>生效</th></tr></thead>
            <tbody>
              {view.values.map((value) => (
                <tr key={value.key}>
                  <td>{value.label}</td>
                  <td><strong className="a5-break">{value.value ?? "—"}</strong>{value.note !== null && <div className="m5-hint">{value.note}</div>}</td>
                  <td>{value.source_label}</td>
                  <td>{APPLIES_LABELS[value.applies]}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
          <dl className="m5-kv">
            {view.paths.map((path) => (
              <div key={path.label}><dt>{path.label}</dt><dd>{path.path === null ? "没有" : <code className="m5-code a5-break">{path.path}</code>}{path.note !== null && <div className="m5-hint">{path.note}</div>}</dd></div>
            ))}
            <div><dt>重启</dt><dd>{view.restart_required ? "有改动要重启才生效" : "不需要：现在的配置都是下一轮或新会话生效"}</dd></div>
          </dl>
          <button type="button" className="btn btn-secondary btn-sm a5-self-start"
            onClick={() => void a5Api.terminalCommand(instance.id).then((next) => {
              setTerminal(next.command ?? next.env.map((e) => `${e.name}='${e.value}'`).join(" ") + "  # 这家的启动命令见下面说明");
              setTerminalNotes(next.notes);
            }).catch((c: unknown) => setError(m5ErrorMessage(c)))}>
            原生终端命令（带正确 env）
          </button>
          {terminal !== null && (
            <>
              <pre className="m5-pre a5-pre">{terminal}</pre>
              {terminalNotes.map((note) => <p key={note} className="m5-hint">{note}</p>)}
            </>
          )}
        </>
      )}
    </article>
  );
}

/* ------------------------------------------------------------ 受管配置 */

export function ManagedConfigSection({ instance, nonce, onNotice }: {
  readonly instance: ExecutorInstanceView; readonly nonce: number; readonly onNotice: NoticeFn;
}) {
  const [plan, setPlan] = useState<ManagedConfigPlanView | null>(null);
  const [history, setHistory] = useState<{ version: number; reason: string; created_at: string; contains_redactions: boolean }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const reload = useCallback(async () => {
    try {
      const [next, versions] = await Promise.all([a5Api.managedConfig(instance.id), a5Api.configHistory(instance.id).catch(() => [])]);
      setPlan(next); setHistory(versions as typeof history);
    } catch (cause) { setError(m5ErrorMessage(cause)); }
  }, [instance.id]);
  useEffect(() => { void reload(); }, [reload, nonce]);

  const apply = async (body: Record<string, unknown>, message: string): Promise<void> => {
    setBusy(true); setError(null);
    try { await a5Api.applyManagedConfig(instance.id, body); await reload(); onNotice({ kind: "success", message }); }
    catch (cause) { setError(m5ErrorMessage(cause)); }
    finally { setBusy(false); }
  };

  return (
    <article className="m5-card">
      <h4 className="m5-card-title">受管配置文件</h4>
      <ErrorLine message={error} />
      {plan === null ? <p className="m5-muted">正在生成预览…</p> : plan.state !== "ready" ? (
        <p className="m5-hint">{plan.reason ?? "这家没有受管配置文件，供应商靠环境变量生效。"}</p>
      ) : (
        <div className="a5-stack-sm">
          {plan.files.map((file) => (
            <div key={file.relative_path} className="m5-subcard">
              <div className="m5-card-head">
                <code className="m5-code">{file.relative_path}</code>
                <span className={`m5-badge ${file.drift === "none" ? "m5-badge-ok" : "m5-badge-warn"}`}>
                  {{ none: "和基线一致", external_change: "被外部改过", missing: "文件不见了", never_applied: "还没应用" }[file.drift]}
                </span>
                <span className="m5-muted">{file.preserves_comments ? "保注释" : "保不了注释"} · {file.preserves_unknown_fields ? "保未知字段" : "未知字段不保"}</span>
              </div>
              {file.limitations.map((l) => <p key={l} className="m5-hint">{l}</p>)}
              {file.diff !== "" ? <pre className="m5-pre a5-pre">{file.diff}</pre> : <p className="m5-hint">生成结果和磁盘上的一样，没什么要写的。</p>}
            </div>
          ))}
          {plan.drift_choices.length > 0 ? (
            <div className="a5-stack-sm">
              <p className="m5-text">你在终端里改过受管配置。NexusCore 不会静默覆盖，选一个：</p>
              {plan.drift_choices.map((choice) => (
                <div key={choice.id} className="a5-inline a5-wrap">
                  <button type="button" className="btn btn-secondary btn-sm" disabled={busy || choice.id === "manual_merge"}
                    onClick={() => void apply({ drift_resolution: choice.id }, `按「${choice.label}」处理完了。`)}>{choice.label}</button>
                  <span className="m5-hint">{choice.consequence}{choice.id === "manual_merge" ? "（手动合并的编辑器还没做：先在终端合并好，再选「以外部为准」）" : ""}</span>
                </div>
              ))}
            </div>
          ) : (
            <button type="button" className="btn btn-secondary btn-sm a5-self-start" disabled={busy}
              onClick={() => void apply({}, "受管配置应用了，基线哈希记下了。")}>应用配置</button>
          )}
          {history.length > 0 && (
            <details>
              <summary>配置历史（{history.length} 版）</summary>
              <ul className="m5-list">
                {history.map((version) => (
                  <li key={version.version} className="m5-item m5-item-compact">
                    <span>第 {version.version} 版 · {version.reason} · {new Date(version.created_at).toLocaleString()}{version.contains_redactions ? " · 含遮盖的秘密字段" : ""}</span>
                    <button type="button" className="btn btn-ghost btn-sm" disabled={busy}
                      onClick={() => void (async () => {
                        setBusy(true);
                        try {
                          const result = await a5Api.rollbackConfig(instance.id, version.version);
                          await reload();
                          onNotice({ kind: "success", message: Array.isArray(result["notes"]) ? (result["notes"] as string[]).join(" ") : "回滚完了。" });
                        } catch (cause) { setError(m5ErrorMessage(cause)); }
                        finally { setBusy(false); }
                      })()}>回滚到这版</button>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
    </article>
  );
}

/* ------------------------------------------------------------ 原生积累 */

export function NativeAssetsSection({ instance, onNotice }: {
  readonly instance: ExecutorInstanceView; readonly onNotice: NoticeFn;
}) {
  const [view, setView] = useState<NativeAssetsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [source, setSource] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [plan, setPlan] = useState<NativeImportPlan | null>(null);
  const [chosen, setChosen] = useState<string[]>([]);
  const [overwrite, setOverwrite] = useState(false);
  const [busy, setBusy] = useState(false);
  const reload = useCallback(async (ws?: string) => {
    try { setView(await a5Api.nativeAssets(instance.id, ws === "" ? undefined : ws)); }
    catch (cause) { setError(m5ErrorMessage(cause)); }
  }, [instance.id]);
  useEffect(() => { void reload(); }, [reload]);

  return (
    <article className="m5-card">
      <h4 className="m5-card-title">原生积累（Skills / MCP / 插件 / 规则）</h4>
      <ErrorLine message={error} />
      {view === null ? <p className="m5-muted">正在盘点（只看名字和个数，不读内容）…</p> : (
        <div className="a5-stack-sm">
          <p className="m5-hint">{view.isolation_note}</p>
          {view.groups.map((group) => (
            <div key={group.kind} className="m5-subcard">
              <div className="m5-card-head">
                <strong>{group.label}</strong>
                <span className="m5-badge m5-badge-muted">
                  {group.state === "no_home" ? "没有受管 home" : group.state === "empty" ? "空的" : group.count === null ? "在" : `${group.count} 个`}
                </span>
                <code className="m5-code">{group.relative_paths.join(" · ")}</code>
              </div>
              {group.entries.length > 0 && (
                <p className="m5-hint a5-break">{group.entries.slice(0, 40).map((e) => e.name).join("、")}{group.entries.length > 40 ? ` …共 ${group.entries.length} 个` : ""}</p>
              )}
              {group.note !== null && <p className="m5-hint">{group.note}</p>}
            </div>
          ))}
          <div className="m5-subcard">
            <strong>规则文件</strong>
            <p className="m5-hint">{view.rules.note}</p>
            <ul className="m5-list">
              {view.rules.files.map((file) => (
                <li key={`${file.location}-${file.name}`} className="m5-item m5-item-compact">
                  <span className={`m5-badge ${file.exists ? "m5-badge-ok" : "m5-badge-muted"}`}>{file.exists ? `在 · ${file.bytes} 字节` : "不在"}</span>
                  <code className="m5-code a5-break">{file.path}</code>
                  <span className="m5-muted">{file.location === "instance_home" ? "实例 home" : "工作区"}</span>
                </li>
              ))}
            </ul>
            <div className="a5-inline a5-wrap">
              <input className="m5-input a5-grow" value={workspace} placeholder="工作区路径（看看那里的规则文件）" autoComplete="off" spellCheck={false} onChange={(e) => setWorkspace(e.target.value)} />
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void reload(workspace.trim())}>看这个工作区</button>
            </div>
          </div>

          {view.home_path !== null && instance.home.mode !== "external" && (
            <details>
              <summary>从我原来的原生目录导入积累</summary>
              <p className="m5-hint">逐项预览后才搬。凭据、配置文件、原生记忆和符号链接一律不搬，预览里会点名原因。</p>
              <div className="a5-inline a5-wrap">
                <input className="m5-input a5-grow" value={source} placeholder="原生目录绝对路径，比如 /home/你/.minimax" autoComplete="off" spellCheck={false} onChange={(e) => setSource(e.target.value)} />
                <button type="button" className="btn btn-secondary btn-sm" disabled={busy || source.trim() === ""}
                  onClick={() => void (async () => {
                    setBusy(true); setError(null);
                    try {
                      const next = await a5Api.nativeImportPlan(instance.id, source.trim());
                      setPlan(next);
                      setChosen(next.items.filter((i) => !i.conflicts_with_existing).map((i) => i.relative_path));
                    } catch (cause) { setError(m5ErrorMessage(cause)); }
                    finally { setBusy(false); }
                  })()}>预览能搬什么</button>
              </div>
              {plan !== null && (
                <div className="a5-stack-sm">
                  {plan.warnings.map((w) => <p key={w} className="m5-hint">{w}</p>)}
                  {plan.items.length === 0 && <EmptyHint text="那个目录里没有能搬的积累。" />}
                  <div className="a5-inline">
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => setChosen(plan.items.map((i) => i.relative_path))}>全勾</button>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => setChosen([])}>全不勾</button>
                    <span className="m5-muted">{chosen.length} / {plan.items.length} 项</span>
                  </div>
                  <ul className="m5-list a5-scroll">
                    {plan.items.map((item) => (
                      <li key={item.relative_path} className="m5-item m5-item-compact">
                        <label className="m5-check">
                          <input type="checkbox" checked={chosen.includes(item.relative_path)}
                            onChange={(e) => setChosen((v) => e.target.checked ? [...v, item.relative_path] : v.filter((p) => p !== item.relative_path))} />
                          <code className="m5-code">{item.relative_path}</code>
                        </label>
                        <span className="m5-muted">{item.label} · {item.files} 个文件 · {(item.bytes / 1024).toFixed(0)}KB</span>
                        {item.contains_executables && <span className="m5-badge m5-badge-warn">含脚本</span>}
                        {item.conflicts_with_existing && <span className="m5-badge m5-badge-warn">实例里已有</span>}
                      </li>
                    ))}
                  </ul>
                  {plan.skipped.length > 0 && (
                    <details><summary>明确不搬的 {plan.skipped.length} 项</summary>
                      <ul className="m5-list">{plan.skipped.map((s) => <li key={s.relative_path} className="m5-item m5-item-compact"><code className="m5-code">{s.relative_path}</code><span className="m5-hint">{s.reason}</span></li>)}</ul>
                    </details>
                  )}
                  <label className="m5-check"><input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} />覆盖实例里同名的</label>
                  <button type="button" className="btn btn-primary btn-sm a5-self-start" disabled={busy || chosen.length === 0}
                    onClick={() => void (async () => {
                      setBusy(true);
                      try {
                        const result = await a5Api.nativeImportConfirm(plan.id, chosen, overwrite);
                        setPlan(null); await reload(workspace.trim());
                        onNotice({ kind: result.skipped.length > 0 ? "warning" : "success", message: `${result.notes.join(" ")}${result.skipped.length > 0 ? ` 没搬成：${result.skipped.map((s) => `${s.relative_path}（${s.reason}）`).join("；")}` : ""}` });
                      } catch (cause) { setError(m5ErrorMessage(cause)); }
                      finally { setBusy(false); }
                    })()}>导入勾选的 {chosen.length} 项</button>
                </div>
              )}
            </details>
          )}
        </div>
      )}
    </article>
  );
}
