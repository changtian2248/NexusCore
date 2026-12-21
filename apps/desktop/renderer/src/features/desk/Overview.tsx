/**
 * D12 工作台总览：冷启动第一屏。边界守住——这不是 Manager 活动中心，
 * 没有离线叙事，只有账本和状态表当下能证明的事。
 */
import type { HarnessDescriptor } from "@nexuscore/contracts";
import { CpuIcon, GaugeIcon, MessageSquareIcon, RefreshIcon } from "../../components/Icons.js";
import { commonText } from "../../i18n/common.js";
import { honestStateOf, installAxisLabel, isRunnable, verificationAxisLabel, visibleHarnesses } from "../../lib/honestState.js";
import { deskApi, type BreakerState, type Digest, type RuntimePresence, type RunningList } from "./api.js";
import type { DeskContext } from "./context.js";
import { compact, duration, full, when } from "./logic.js";
import { deskText as t } from "./strings.js";
import { Bars, Card, Empty, PanelState, Stat, Tag, useLoad } from "./ui.js";

export function HealthList({ harnesses, breakers }: { harnesses: readonly HarnessDescriptor[]; breakers: BreakerState[] }) {
  return (
    <ul className="desk-health">
      {visibleHarnesses(harnesses, false).map((h) => {
        const honest = honestStateOf(h);
        const verified = honest.verification.level === "e2e_verified";
        const open = breakers.filter((b) => b.harness === h.id && b.state !== "closed");
        return (
          <li key={h.id} className={isRunnable(h) ? undefined : "is-blocked"}>
            {/* 绿点只给「能跑且真验证过」。未验证是空心，跑不了是红。 */}
            <span className={`desk-dot ${!isRunnable(h) ? "is-bad" : verified ? "is-ok" : "is-unverified"}`} aria-hidden="true" />
            <div>
              <p className="desk-health-name">{h.name}
                <Tag tone={verified ? "ok" : "warn"}>{verificationAxisLabel(h)}</Tag>
                {open.map((b) => <Tag key={b.key} tone="bad">{t.dispatch.breakerStates[b.state] ?? b.state}</Tag>)}
              </p>
              {!isRunnable(h) && h.unavailable_reason
                ? <details className="desk-meta"><summary>{installAxisLabel(h)}</summary>{h.unavailable_reason}</details>
                : <p className="desk-meta">{installAxisLabel(h)}{honest.run_warning ? ` · ${honest.run_warning}` : ""}</p>}
              {open.map((b) => (
                <p key={b.key} className="desk-meta tone-bad">{b.reason ?? b.last_class ?? ""}
                  {b.recover_at ? ` · ${t.overview.recoverAt(when(b.recover_at))}` : ""}</p>
              ))}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

export function OverviewView({ ctx, digest, running, presence, breakers }: {
  ctx: DeskContext; digest: Digest; running: RunningList; presence: RuntimePresence; breakers: BreakerState[];
}) {
  const open = breakers.filter((b) => b.state !== "closed");
  return (
    <>
      {digest.emergency_stop && <div className="desk-error" role="alert">{t.overview.estopOn}
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => ctx.go("running")}>{t.overview.goRunning}</button></div>}
      <div className="desk-stats">
        <Stat icon={<CpuIcon size={17} />} label={t.overview.runningNow} value={String(running.items.length)}
          note={running.items.length ? running.items.slice(0, 2).map((i) => i.label).join(" · ") : t.overview.nothingRunning}
          onClick={() => ctx.go("running")} actionLabel={t.overview.goRunning} />
        <Stat icon={<MessageSquareIcon size={17} />} label={t.overview.pending} value={String(digest.pending_count)}
          tone={digest.pending_count ? "warn" : undefined}
          note={digest.pending_approvals[0]?.summary ?? t.overview.nothingPending}
          onClick={() => ctx.go("inbox")} actionLabel={t.overview.goInbox} />
        <Stat icon={<GaugeIcon size={17} />} label={t.overview.spend24} value={compact(digest.spend.tokens)}
          note={`${t.overview.output} ${compact(digest.spend.output_tokens)} · ${t.common.calls(String(digest.spend.calls))}`}
          onClick={() => ctx.go("budget")} actionLabel={t.overview.goBudget} />
        <Stat icon={<RefreshIcon size={17} />} label={t.overview.nextWake} value={presence.next_wake_at ? when(presence.next_wake_at) : "—"}
          note={presence.next_wake_at ? t.overview.wakesActive(String(digest.wakes.active), String(digest.wakes.missed_total)) : t.overview.noWake}
          onClick={() => ctx.go("wakes")} actionLabel={t.overview.goWakes} />
      </div>

      {/* B14 没做之前的无条件事实，服务端给原文，界面不各写各的。 */}
      <p className="desk-presence" role="note">{presence.warning}
        {digest.quiet_hours_now ? ` ${t.overview.quietNow}${commonText.period}` : ""}</p>

      <div className="desk-grid">
        <Card title={t.overview.health} sub={t.overview.healthSub}
          action={<Tag tone={open.length ? "bad" : "ok"}>{open.length ? t.overview.breakersOpen(String(open.length)) : t.overview.breakersOk}</Tag>}>
          {ctx.harnessesError && <p className="desk-meta tone-bad" role="alert">{ctx.harnessesError}</p>}
          <HealthList harnesses={ctx.harnesses} breakers={breakers} />
        </Card>

        <Card title={t.overview.digest} sub={t.overview.digestSub}>
          <dl className="desk-kv">
            <div><dt>{t.overview.cycles}</dt><dd>
              {digest.cycles.length ? digest.cycles.map((c) => `${c.status} ${c.n}`).join(" · ") : t.common.none}
              {digest.empty_cycles > 0 && <span className="desk-meta"> · {t.overview.emptyCycles(String(digest.empty_cycles))}</span>}
            </dd></div>
            <div><dt>{t.overview.tasks}</dt><dd>{digest.tasks.length ? digest.tasks.map((c) => `${c.status} ${c.n}`).join(" · ") : t.common.none}</dd></div>
            <div><dt>{t.overview.missions}</dt><dd>{digest.missions.length
              ? digest.missions.map((m) => (
                <button key={m.id} type="button" className="desk-link" onClick={() => ctx.openMission(m.id)}>
                  {m.title} <span className="desk-meta">{m.status}{m.next_wake_at ? ` · ${when(m.next_wake_at)}` : ""}</span>
                </button>))
              : t.common.none}</dd></div>
          </dl>
          {digest.spend.by_entry.length > 0 && (
            <><h4 className="desk-subhead">{t.overview.byEntry}</h4>
              <Bars rows={digest.spend.by_entry.map((e) => ({ key: e.entry, label: e.entry, value: e.tokens, note: t.common.calls(String(e.calls)) }))} /></>
          )}
        </Card>

        <Card title={t.overview.runningNow}>
          {running.items.length === 0 ? <Empty>{t.overview.nothingRunning}</Empty> : (
            <ul className="desk-rows">
              {running.items.slice(0, 8).map((i) => (
                <li key={`${i.kind}:${i.id}`}>
                  <span className="desk-pulse" aria-hidden="true" />
                  <div><p>{i.label}</p>
                    <p className="desk-meta">{t.running.kinds[i.kind] ?? i.kind} · {i.status}
                      {i.harness ? ` · ${i.harness}` : ""} · {duration(i.elapsed_ms)}
                      {i.tokens_reserved !== null ? ` · ${t.running.reserved} ${full(i.tokens_reserved)}` : ""}</p></div>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card title={t.overview.stuck}>
          {digest.stuck_tasks.length === 0 ? <Empty>{t.overview.stuckNone}</Empty> : (
            <ul className="desk-rows">
              {digest.stuck_tasks.slice(0, 8).map((task) => (
                <li key={task.id}><Tag tone={task.status === "failed" ? "bad" : "warn"}>{task.status}</Tag>
                  <div><p>{task.title}</p>{task.status_reason && <p className="desk-meta">{task.status_reason}</p>}</div></li>
              ))}
            </ul>
          )}
        </Card>

        <Card title={t.overview.recentSessions} span
          action={<button type="button" className="btn btn-primary btn-sm" onClick={ctx.newSession}>{t.overview.newSession}</button>}>
          {ctx.sessions.length === 0 ? <Empty>{t.overview.noSessions}</Empty> : (
            <ul className="desk-session-grid">
              {ctx.sessions.slice(0, 9).map((s) => (
                <li key={s.id}>
                  <button type="button" onClick={() => ctx.openSession(s.id)}>
                    <span className={`status-dot status-dot-${s.status}`} aria-hidden="true" />
                    <span className="desk-session-title">{s.title || s.id.slice(0, 8)}</span>
                    <span className="desk-meta">{s.harness}{s.model ? ` · ${s.model}` : ""} · {when(s.updated_at)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </>
  );
}

export function OverviewPanel({ ctx }: { ctx: DeskContext }) {
  const load = useLoad(async () => {
    const [digest, running, presence, breakers] = await Promise.all([
      deskApi.digest(24), deskApi.running(), deskApi.presence(), deskApi.breakers(),
    ]);
    return { digest, running, presence, breakers: breakers.breakers };
  }, [], 15_000);
  return (
    <PanelState load={load}>
      {load.data && <OverviewView ctx={ctx} {...load.data} />}
    </PanelState>
  );
}
