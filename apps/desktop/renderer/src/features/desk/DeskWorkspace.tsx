import { Quota } from "../control/Quota.js";
import { Rules } from "../control/Rules.js";
/**
 * 工作台：D12 的信息架构落点。
 *
 * 开工前先定的规矩（docs/STAGE7_UI.md 有全文）：第六阶段的新面不塞进设置，
 * 开一个顶级页。总览是冷启动第一屏；唤醒/扩展/摘要/审计/在跑/预算/调度
 * 是它的子页签；预飞不进这里——它属于发送那一刻，挂在输入框上。
 * 每个页签一个 ErrorBoundary，崩一块不塌整页。
 */
import { useThemedRoute } from "../../themes/transition/route.js";
import { type KeyboardEvent } from "react";
import { Orbit } from "../../themes/abyss/Orbit.js";
import { SignalMark } from "../../themes/ember/SignalMark.js";
import { useSkin } from "../../lib/themePack.js";
import { ErrorBoundary } from "../../components/ErrorBoundary.js";
import { AuditPanel, DispatchPanel } from "./DispatchAudit.js";
import { BudgetPanel } from "./Budget.js";
import { ExtensionsPanel } from "./Extensions.js";
import { InboxPanel } from "./Inbox.js";
import { RunningPanel, WakesPanel } from "./Ops.js";
import { OverviewPanel } from "./Overview.js";
import type { DeskContext, DeskTab } from "./context.js";
import { deskText as t } from "./strings.js";
import "./desk.css";

export const DESK_TABS: DeskTab[] = ["overview", "inbox", "running", "wakes", "budget", "extensions", "dispatch", "audit"];

export function DeskWorkspace({ ctx: base, initialTab }: {
  ctx: Omit<DeskContext, "go">; initialTab?: DeskTab;
}) {
  const skin = useSkin();
  const [tab, go, panel] = useThemedRoute<DeskTab>(initialTab ?? "overview");
  // D12 的验收是冷启动第一屏能回答在跑/花了/等批，所以页签故意不记：
  // 每次打开都回总览。布局记忆（D15）管侧栏折叠、分屏和外观，不抢这一屏。
  const ctx: DeskContext = { ...base, go };

  const move = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const n = DESK_TABS.length;
    const next = event.key === "ArrowRight" ? (index + 1) % n
      : event.key === "ArrowLeft" ? (index + n - 1) % n
      : event.key === "Home" ? 0 : event.key === "End" ? n - 1 : -1;
    const target = DESK_TABS[next];
    if (!target) return;
    event.preventDefault();
    event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(`[data-desk="${target}"]`)?.focus();
    go(target);
  };

  return (
    <div className="desk" data-testid="desk-workspace">
      <header className="desk-head">
        {skin === "abyss" && <Orbit />}
        {skin === "ember" && <SignalMark />}
        <div className="desk-head-line" aria-hidden="true"><i /></div>
        <h2>{t.title}</h2>
        <nav className="desk-tabs" role="tablist" aria-label={t.title}>
          {DESK_TABS.map((id, index) => (
            <button key={id} type="button" role="tab" data-desk={id} aria-selected={tab === id}
              tabIndex={tab === id ? 0 : -1} className={tab === id ? "is-active" : undefined}
              onClick={() => go(id)} onKeyDown={(e) => move(e, index)}>
              {t.tabs[id]}
            </button>
          ))}
        </nav>
      </header>
      <div className="desk-body" ref={panel} role="tabpanel" data-desk-panel={tab} aria-label={t.tabs[tab]}>
        <ErrorBoundary key={tab} label={t.tabs[tab]}>
          {tab === "overview" ? <OverviewPanel ctx={ctx} />
            : tab === "inbox" ? <InboxPanel ctx={ctx} />
            : tab === "running" ? <RunningPanel ctx={ctx} />
            : tab === "wakes" ? <WakesPanel ctx={ctx} />
            : tab === "budget" ? <><Quota /><BudgetPanel ctx={ctx} /></>
            : tab === "extensions" ? <ExtensionsPanel ctx={ctx} />
            : tab === "dispatch" ? <><Rules /><DispatchPanel ctx={ctx} /></>
            : <AuditPanel />}
        </ErrorBoundary>
      </div>
    </div>
  );
}
