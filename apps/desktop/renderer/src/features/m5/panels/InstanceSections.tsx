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
import { instanceSectionsText } from "./InstanceSections.strings.js";
import { commonText } from "../../../i18n/common.js";
import { lazy } from "../../../i18n/locale.js";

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
  const activeAttemptId = useRef<string | null>(null);
  const mounted = useRef(true);

  const refresh = useCallback(async () => {
    try {
      const [nextProbe, nextMethods] = await Promise.all([a5Api.authProbe(instance.id), a5Api.authMethods(instance.harness)]);
      setProbe(nextProbe); setMethods(nextMethods);
    } catch (cause) { setError(m5ErrorMessage(cause)); }
  }, [instance.id, instance.harness]);
  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => () => {
    mounted.current = false;
    activeAttemptId.current = null;
    if (timer.current !== null) window.clearInterval(timer.current);
  }, []);

  if (!provider.official) {
    return (
      <article className="m5-card">
        <h4 className="m5-card-title">{instanceSectionsText.authentication}</h4>
        <p className="m5-hint">{probe?.detail ?? instanceSectionsText.checkingWhetherTheCredentialIs}{probe?.next_step ? instanceSectionsText.nextStep(probe.next_step) : ""}</p>
      </article>
    );
  }
  const oauth = methods.filter((m) => m.kind === "official_oauth");
  const poll = (id: string): void => {
    activeAttemptId.current = id;
    if (timer.current !== null) window.clearInterval(timer.current);
    timer.current = window.setInterval(() => {
      void a5Api.loginAttempt(id).then((next) => {
        if (!mounted.current || activeAttemptId.current !== id) return;
        setAttempt(next);
        if (["succeeded", "failed", "cancelled", "timed_out", "blocked"].includes(next.state)) {
          if (timer.current !== null) window.clearInterval(timer.current);
          timer.current = null;
          activeAttemptId.current = null;
          void refresh(); void onChanged();
        }
      }).catch(() => undefined);
    }, 1500);
  };

  return (
    <article className="m5-card">
      <div className="m5-card-head">
        <h4 className="m5-card-title">{instanceSectionsText.officialLogin}</h4>
        {probe !== null && (
          <span className={`m5-badge ${probe.state === "logged_in" ? "m5-badge-ok" : probe.state === "unknown" ? "m5-badge-muted" : "m5-badge-warn"}`}>
            {{ logged_in: instanceSectionsText.loggedIn, not_logged_in: instanceSectionsText.notLoggedIn, expired: instanceSectionsText.expired, banned: instanceSectionsText.accountRestricted, api_key_set: instanceSectionsText.credentialPresent, unknown: instanceSectionsText.canTTell }[probe.state]}
          </span>
        )}
      </div>
      <ErrorLine message={error} />
      <p className="m5-hint">{probe?.detail ?? instanceSectionsText.probingTheLoginStateExistence}</p>
      <p className="m5-hint">{instanceSectionsText.subscriptionsOnlyEverUseThe}</p>
      {oauth.length === 0 && <p className="m5-hint">{instanceSectionsText.thisExecutorHasNoRegistered}{methods.map((m) => m.note).join(" ")}</p>}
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
            <span className="m5-muted">{instanceSectionsText.command}{method.command_evidence === "probed" ? instanceSectionsText.seenByProbes : instanceSectionsText.fromTheOfficialDocumentation}{instanceSectionsText.theWholeFlow}{method.flow_evidence === "pending_real_call" ? instanceSectionsText.hasnTRunThroughWith : instanceSectionsText.isVerified}</span>
          </div>
          <p className="m5-hint">{method.note}</p>
        </div>
      ))}
      {attempt !== null && (
        <div className="m5-subcard">
          <div className="m5-card-head">
            <strong>{instanceSectionsText.loginAttempt}{{ created: instanceSectionsText.created, launching: instanceSectionsText.launching, awaiting_user: instanceSectionsText.waitingForYouToFinish, verifying: instanceSectionsText.confirmingTheLoginState, succeeded: instanceSectionsText.succeeded, failed: instanceSectionsText.didnTFinish, cancelled: instanceSectionsText.canceled, timed_out: instanceSectionsText.timedOut, blocked: instanceSectionsText.blockedYourPasswordIsnT }[attempt.state]}</strong>
            {!["succeeded", "failed", "cancelled", "timed_out", "blocked"].includes(attempt.state) && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => void a5Api.cancelLogin(attempt.id).then(setAttempt)}>{instanceSectionsText.cancel}</button>
            )}
          </div>
          {attempt.urls.map((url) => <p key={url} className="a5-break"><a href={url} target="_blank" rel="noreferrer">{url}</a></p>)}
          {attempt.device_codes.length > 0 && <p>{instanceSectionsText.deviceCode}{attempt.device_codes.map((c) => <code key={c} className="m5-code">{c}</code>)}</p>}
          {attempt.hint !== null && <p className="m5-hint">{attempt.hint}</p>}
          {attempt.output_tail !== "" && <pre className="m5-pre a5-pre">{attempt.output_tail}</pre>}
          {attempt.manual_command !== null && (
            <details><summary>{instanceSectionsText.advancedManualMethods}</summary><pre className="m5-pre a5-pre">{attempt.manual_command}</pre></details>
          )}
        </div>
      )}
      <details>
        <summary>{instanceSectionsText.importMyExistingNativeConfiguration}</summary>
        <p className="m5-hint">{instanceSectionsText.youPreviewItemByItem}</p>
        <div className="a5-inline a5-wrap">
          <input className="m5-input a5-grow" value={importPath} placeholder={instanceSectionsText.absolutePathOfTheNative} autoComplete="off" spellCheck={false} onChange={(e) => setImportPath(e.target.value)} />
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy || importPath.trim() === ""}
            onClick={() => void (async () => {
              setBusy(true); setError(null);
              try { const next = await a5Api.authImportPlan(instance.id, importPath.trim()); setPlan(next); setChosen(next.files.map((f) => f.relative_path)); }
              catch (cause) { setError(m5ErrorMessage(cause)); }
              finally { setBusy(false); }
            })()}>{instanceSectionsText.preview}</button>
        </div>
        {plan !== null && (
          <div className="a5-stack-sm">
            {plan.files.length === 0 && <EmptyHint text={instanceSectionsText.thatDirectoryDoesnTContain} />}
            {plan.files.map((file) => (
              <label key={file.relative_path} className="m5-check">
                <input type="checkbox" checked={chosen.includes(file.relative_path)}
                  onChange={(e) => setChosen((v) => e.target.checked ? [...v, file.relative_path] : v.filter((p) => p !== file.relative_path))} />
                <code className="m5-code">{file.relative_path}</code> {file.bytes}{instanceSectionsText.bytes}
                {file.contains_oauth_refresh && <span className="m5-badge m5-badge-warn">{instanceSectionsText.containsARefreshToken}</span>}
                {file.conflicts_with_existing && <span className="m5-badge m5-badge-warn">{instanceSectionsText.alreadyInTheInstance}</span>}
              </label>
            ))}
            {plan.warnings.map((w) => <p key={w} className="m5-hint">{w}</p>)}
            <label className="m5-check"><input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} />{instanceSectionsText.overwriteFilesWithTheSame}</label>
            <button type="button" className="btn btn-primary btn-sm a5-self-start" disabled={busy || chosen.length === 0}
              onClick={() => void (async () => {
                setBusy(true);
                try { await a5Api.authImportConfirm(plan.id, chosen, overwrite); setPlan(null); await refresh(); await onChanged(); onNotice({ kind: "success", message: instanceSectionsText.importDoneWhetherTheLogin }); }
                catch (cause) { setError(m5ErrorMessage(cause)); }
                finally { setBusy(false); }
              })()}>{instanceSectionsText.moveThe}{chosen.length}{instanceSectionsText.files}</button>
          </div>
        )}
      </details>
    </article>
  );
}

/* -------------------------------------------------------- 连接测试三档 */

const TIERS: { id: ConnectionTestTier; label: string; blurb: string }[] = lazy(() => ([
  { id: "local", label: instanceSectionsText.n1LocalCheck, blurb: instanceSectionsText.installedOrNotSlotsWhether },
  { id: "auth", label: instanceSectionsText.n2AuthenticationCheck, blurb: instanceSectionsText.whetherTheLoginStateOr },
  { id: "real_call", label: instanceSectionsText.n3RealCall, blurb: instanceSectionsText.sendsOneMinimalRealCall },
]));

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
      <h4 className="m5-card-title">{instanceSectionsText.connectionTests}</h4>
      <p className="m5-hint">{instanceSectionsText.theThreeTiersReportSeparately}</p>
      <ErrorLine message={error} />
      {TIERS.map((tier) => {
        const result = results[tier.id];
        return (
          <div key={tier.id} className="m5-subcard">
            <div className="m5-card-head">
              <strong>{tier.label}</strong>
              {result !== undefined && (
                <span className={`m5-badge ${{ pass: "m5-badge-ok", fail: "m5-badge-bad", warn: "m5-badge-warn", blocked: "m5-badge-warn", needs_confirmation: "m5-badge-muted" }[result.verdict]}`}>
                  {{ pass: instanceSectionsText.thisTierPassed, fail: instanceSectionsText.thisTierDidnTPass, warn: instanceSectionsText.somethingNeedsAttention, blocked: instanceSectionsText.blocked, needs_confirmation: instanceSectionsText.notRunYetWaitingFor }[result.verdict]}
                </span>
              )}
              <button type="button" className="btn btn-secondary btn-sm" disabled={busy !== null} data-testid={`connection-test-${tier.id}`}
                onClick={() => void run(tier.id)}>
                {busy === tier.id ? instanceSectionsText.running : tier.id === "real_call" ? instanceSectionsText.seeWhatItCosts : instanceSectionsText.runThisTier}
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
                    {busy === "real_call" ? instanceSectionsText.theModelIsAnswering : instanceSectionsText.confirmSpendingALittleQuota}
                  </button>
                )}
                <ul className="a5-checks">
                  {result.checks.map((check) => <CheckRow key={check.id} state={check.state} label={check.label} detail={check.detail} nextStep={check.next_step} />)}
                </ul>
                {result.real_call !== null && (
                  <dl className="m5-kv">
                    <div><dt>{instanceSectionsText.model}</dt><dd>{result.real_call.model_requested ?? instanceSectionsText.toolDefault}</dd></div>
                    <div><dt>{instanceSectionsText.usage}</dt><dd>{result.real_call.usage === null ? instanceSectionsText.upstreamDidnTReturnUsage : instanceSectionsText.inputOutputTotal(result.real_call.usage.input_tokens ?? "?", result.real_call.usage.output_tokens ?? "?", result.real_call.usage.total_tokens ?? "?")}</dd></div>
                    <div><dt>{instanceSectionsText.elapsed}</dt><dd>{(result.real_call.elapsed_ms / 1000).toFixed(1)}{instanceSectionsText.s}</dd></div>
                    <div><dt>{instanceSectionsText.ledgerReceipt}</dt><dd><code className="m5-code">{result.real_call.budget_receipt_id}</code></dd></div>
                    <div><dt>{instanceSectionsText.testSession}</dt><dd><code className="m5-code">{result.real_call.session_id}</code>{instanceSectionsText.keptTheRawEventsAre}</dd></div>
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
      <h4 className="m5-card-title">{instanceSectionsText.currentEffectiveConfiguration}</h4>
      <ErrorLine message={error} />
      {view === null ? <p className="m5-muted">{instanceSectionsText.workingItOut}</p> : (
        <>
          <div className="m5-table-wrap"><table className="m5-table">
            <thead><tr><th>{instanceSectionsText.item}</th><th>{instanceSectionsText.effectiveValue}</th><th>{instanceSectionsText.from}</th><th>{instanceSectionsText.applies}</th></tr></thead>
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
              <div key={path.label}><dt>{path.label}</dt><dd>{path.path === null ? instanceSectionsText.none : <code className="m5-code a5-break">{path.path}</code>}{path.note !== null && <div className="m5-hint">{path.note}</div>}</dd></div>
            ))}
            <div><dt>{instanceSectionsText.restart}</dt><dd>{view.restart_required ? instanceSectionsText.someChangesNeedARestart : instanceSectionsText.notNeededEverythingCurrentApplies}</dd></div>
          </dl>
          <button type="button" className="btn btn-secondary btn-sm a5-self-start"
            onClick={() => void a5Api.terminalCommand(instance.id).then((next) => {
              setTerminal(next.command ?? next.env.map((e) => `${e.name}='${e.value}'`).join(" ") + instanceSectionsText.thisExecutorSLaunchCommand);
              setTerminalNotes(next.notes);
            }).catch((c: unknown) => setError(m5ErrorMessage(c)))}>
            {instanceSectionsText.nativeTerminalCommandWithThe}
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
      <h4 className="m5-card-title">{instanceSectionsText.managedConfigurationFile}</h4>
      <ErrorLine message={error} />
      {plan === null ? <p className="m5-muted">{instanceSectionsText.generatingThePreview}</p> : plan.state !== "ready" ? (
        <p className="m5-hint">{plan.reason ?? instanceSectionsText.thisExecutorHasNoManaged}</p>
      ) : (
        <div className="a5-stack-sm">
          {plan.files.map((file) => (
            <div key={file.relative_path} className="m5-subcard">
              <div className="m5-card-head">
                <code className="m5-code">{file.relative_path}</code>
                <span className={`m5-badge ${file.drift === "none" ? "m5-badge-ok" : "m5-badge-warn"}`}>
                  {{ none: instanceSectionsText.matchesTheBaseline, external_change: instanceSectionsText.changedExternally, missing: instanceSectionsText.fileIsGone, never_applied: instanceSectionsText.notAppliedYet }[file.drift]}
                </span>
                <span className="m5-muted">{file.preserves_comments ? instanceSectionsText.keepsComments : instanceSectionsText.canTKeepComments} · {file.preserves_unknown_fields ? instanceSectionsText.keepsUnknownFields : instanceSectionsText.unknownFieldsArenTKept}</span>
              </div>
              {file.limitations.map((l) => <p key={l} className="m5-hint">{l}</p>)}
              {file.diff !== "" ? <pre className="m5-pre a5-pre">{file.diff}</pre> : <p className="m5-hint">{instanceSectionsText.theGeneratedResultMatchesWhat}</p>}
            </div>
          ))}
          {plan.drift_choices.length > 0 ? (
            <div className="a5-stack-sm">
              <p className="m5-text">{instanceSectionsText.youChangedTheManagedConfiguration}</p>
              {plan.drift_choices.map((choice) => (
                <div key={choice.id} className="a5-inline a5-wrap">
                  <button type="button" className="btn btn-secondary btn-sm" disabled={busy || choice.id === "manual_merge"}
                    onClick={() => void apply({ drift_resolution: choice.id }, instanceSectionsText.handledAs(choice.label))}>{choice.label}</button>
                  <span className="m5-hint">{choice.consequence}{choice.id === "manual_merge" ? instanceSectionsText.thereSNoManualMerge : ""}</span>
                </div>
              ))}
            </div>
          ) : (
            <button type="button" className="btn btn-secondary btn-sm a5-self-start" disabled={busy}
              onClick={() => void apply({}, instanceSectionsText.managedConfigurationAppliedAndThe)}>{instanceSectionsText.applyConfiguration}</button>
          )}
          {history.length > 0 && (
            <details>
              <summary>{instanceSectionsText.configurationHistory}{history.length}{instanceSectionsText.versions}</summary>
              <ul className="m5-list">
                {history.map((version) => (
                  <li key={version.version} className="m5-item m5-item-compact">
                    <span>{instanceSectionsText.version}{version.version}{instanceSectionsText.text}{version.reason} · {new Date(version.created_at).toLocaleString()}{version.contains_redactions ? instanceSectionsText.containsMaskedSecretFields : ""}</span>
                    <button type="button" className="btn btn-ghost btn-sm" disabled={busy}
                      onClick={() => void (async () => {
                        setBusy(true);
                        try {
                          const result = await a5Api.rollbackConfig(instance.id, version.version);
                          await reload();
                          onNotice({ kind: "success", message: Array.isArray(result["notes"]) ? (result["notes"] as string[]).join(" ") : instanceSectionsText.rolledBack });
                        } catch (cause) { setError(m5ErrorMessage(cause)); }
                        finally { setBusy(false); }
                      })()}>{instanceSectionsText.rollBackToThisVersion}</button>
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
      <h4 className="m5-card-title">{instanceSectionsText.nativeAccumulationSkillsMcpPlugins}</h4>
      <ErrorLine message={error} />
      {view === null ? <p className="m5-muted">{instanceSectionsText.takingInventoryNamesAndCounts}</p> : (
        <div className="a5-stack-sm">
          <p className="m5-hint">{view.isolation_note}</p>
          {view.groups.map((group) => (
            <div key={group.kind} className="m5-subcard">
              <div className="m5-card-head">
                <strong>{group.label}</strong>
                <span className="m5-badge m5-badge-muted">
                  {group.state === "no_home" ? instanceSectionsText.noManagedHome : group.state === "empty" ? instanceSectionsText.empty : group.count === null ? instanceSectionsText.present : instanceSectionsText.items(group.count)}
                </span>
                <code className="m5-code">{group.relative_paths.join(" · ")}</code>
              </div>
              {group.entries.length > 0 && (
                <p className="m5-hint a5-break">{group.entries.slice(0, 40).map((e) => e.name).join(commonText.listSep)}{group.entries.length > 40 ? instanceSectionsText.inTotal(group.entries.length) : ""}</p>
              )}
              {group.note !== null && <p className="m5-hint">{group.note}</p>}
            </div>
          ))}
          <div className="m5-subcard">
            <strong>{instanceSectionsText.ruleFiles}</strong>
            <p className="m5-hint">{view.rules.note}</p>
            <ul className="m5-list">
              {view.rules.files.map((file) => (
                <li key={`${file.location}-${file.name}`} className="m5-item m5-item-compact">
                  <span className={`m5-badge ${file.exists ? "m5-badge-ok" : "m5-badge-muted"}`}>{file.exists ? instanceSectionsText.presentBytes(file.bytes) : instanceSectionsText.absent}</span>
                  <code className="m5-code a5-break">{file.path}</code>
                  <span className="m5-muted">{file.location === "instance_home" ? instanceSectionsText.instanceHome : instanceSectionsText.workspace}</span>
                </li>
              ))}
            </ul>
            <div className="a5-inline a5-wrap">
              <input className="m5-input a5-grow" value={workspace} placeholder={instanceSectionsText.workspacePathLookAtThe} autoComplete="off" spellCheck={false} onChange={(e) => setWorkspace(e.target.value)} />
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void reload(workspace.trim())}>{instanceSectionsText.lookAtThisWorkspace}</button>
            </div>
          </div>

          {view.home_path !== null && instance.home.mode !== "external" && (
            <details>
              <summary>{instanceSectionsText.importAccumulationFromMyOriginal}</summary>
              <p className="m5-hint">{instanceSectionsText.nothingMovesUntilYouPreview}</p>
              <div className="a5-inline a5-wrap">
                <input className="m5-input a5-grow" value={source} placeholder={instanceSectionsText.absolutePathOfTheNativeDirectoryLike} autoComplete="off" spellCheck={false} onChange={(e) => setSource(e.target.value)} />
                <button type="button" className="btn btn-secondary btn-sm" disabled={busy || source.trim() === ""}
                  onClick={() => void (async () => {
                    setBusy(true); setError(null);
                    try {
                      const next = await a5Api.nativeImportPlan(instance.id, source.trim());
                      setPlan(next);
                      setChosen(next.items.filter((i) => !i.conflicts_with_existing).map((i) => i.relative_path));
                    } catch (cause) { setError(m5ErrorMessage(cause)); }
                    finally { setBusy(false); }
                  })()}>{instanceSectionsText.previewWhatCanMove}</button>
              </div>
              {plan !== null && (
                <div className="a5-stack-sm">
                  {plan.warnings.map((w) => <p key={w} className="m5-hint">{w}</p>)}
                  {plan.items.length === 0 && <EmptyHint text={instanceSectionsText.thatDirectoryHasNoAccumulation} />}
                  <div className="a5-inline">
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => setChosen(plan.items.map((i) => i.relative_path))}>{instanceSectionsText.selectAll}</button>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => setChosen([])}>{instanceSectionsText.selectNone}</button>
                    <span className="m5-muted">{chosen.length} / {plan.items.length}{instanceSectionsText.items2}</span>
                  </div>
                  <ul className="m5-list a5-scroll">
                    {plan.items.map((item) => (
                      <li key={item.relative_path} className="m5-item m5-item-compact">
                        <label className="m5-check">
                          <input type="checkbox" checked={chosen.includes(item.relative_path)}
                            onChange={(e) => setChosen((v) => e.target.checked ? [...v, item.relative_path] : v.filter((p) => p !== item.relative_path))} />
                          <code className="m5-code">{item.relative_path}</code>
                        </label>
                        <span className="m5-muted">{item.label} · {item.files}{instanceSectionsText.files2}{(item.bytes / 1024).toFixed(0)}KB</span>
                        {item.contains_executables && <span className="m5-badge m5-badge-warn">{instanceSectionsText.containsScripts}</span>}
                        {item.conflicts_with_existing && <span className="m5-badge m5-badge-warn">{instanceSectionsText.alreadyInTheInstance}</span>}
                      </li>
                    ))}
                  </ul>
                  {plan.skipped.length > 0 && (
                    <details><summary>{instanceSectionsText.explicitlyNotMoving}{plan.skipped.length}{instanceSectionsText.items2}</summary>
                      <ul className="m5-list">{plan.skipped.map((s) => <li key={s.relative_path} className="m5-item m5-item-compact"><code className="m5-code">{s.relative_path}</code><span className="m5-hint">{s.reason}</span></li>)}</ul>
                    </details>
                  )}
                  <label className="m5-check"><input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} />{instanceSectionsText.overwriteSameNamedItemsIn}</label>
                  <button type="button" className="btn btn-primary btn-sm a5-self-start" disabled={busy || chosen.length === 0}
                    onClick={() => void (async () => {
                      setBusy(true);
                      try {
                        const result = await a5Api.nativeImportConfirm(plan.id, chosen, overwrite);
                        setPlan(null); await reload(workspace.trim());
                        onNotice({ kind: result.skipped.length > 0 ? "warning" : "success", message: `${result.notes.join(" ")}${result.skipped.length > 0 ? instanceSectionsText.didnTMove(result.skipped.map((s) => `${s.relative_path}${commonText.openParen}${s.reason}${commonText.closeParen}`).join(commonText.semi)) : ""}` });
                      } catch (cause) { setError(m5ErrorMessage(cause)); }
                      finally { setBusy(false); }
                    })()}>{instanceSectionsText.importTheSelected}{chosen.length}{instanceSectionsText.items2}</button>
                </div>
              )}
            </details>
          )}
        </div>
      )}
    </article>
  );
}
