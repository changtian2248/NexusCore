/**
 * D12 双窗格最小版：右边只读的第二个会话，用来比两家对同一问题的回答。
 * 细节（拖动分隔、同步滚动、第三窗格）故意没做——工时先给页签和性能，
 * 砍了什么写在 docs/STAGE7_UI.md。
 */
import type { SessionView } from "@nexuscore/contracts";
import { deskText as t } from "../features/desk/strings.js";
import type { SessionEventState } from "../lib/eventStore.js";
import { MessageList } from "./MessageList.js";

export function SplitSession({ session, sessionState, history, onClose, onSwitch }: {
  session: SessionView;
  sessionState: SessionEventState | undefined;
  history?: string | undefined;
  onClose: () => void;
  onSwitch: () => void;
}) {
  return (
    <section className="session-split-side" aria-label={session.title || session.id}>
      <header className="session-split-head">
        <span className={`status-dot status-dot-${session.status}`} aria-hidden="true" />
        <b>{session.title || session.id.slice(0, 8)}</b>
        <span className="desk-meta">{session.harness}{session.model ? ` · ${session.model}` : ""}</span>
        <span className="desk-push" />
        <button type="button" className="btn btn-secondary btn-sm" onClick={onSwitch}>{t.split.switchTo}</button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onClose} aria-label={t.split.close}>×</button>
      </header>
      <p className="desk-meta" style={{ padding: "6px 14px 0" }}>{t.split.note}</p>
      <MessageList session={session} sessionState={sessionState} history={history} />
    </section>
  );
}

export function SplitPicker({ sessions, currentId, onPick }: {
  sessions: readonly SessionView[]; currentId: string; onPick: (id: string) => void;
}) {
  const others = sessions.filter((s) => s.id !== currentId);
  if (others.length === 0) return null;
  return (
    <select className="desk-input is-inline" value="" aria-label={t.split.pick} title={t.split.open}
      onChange={(e) => { if (e.target.value) onPick(e.target.value); }}>
      <option value="">{t.split.open}</option>
      {others.slice(0, 80).map((s) => (
        <option key={s.id} value={s.id}>{s.title || s.id.slice(0, 8)} · {s.harness}</option>
      ))}
    </select>
  );
}
