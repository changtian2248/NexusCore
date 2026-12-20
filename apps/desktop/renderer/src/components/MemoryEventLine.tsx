import type { SessionMemoryEvent } from "../lib/eventStore.js";
import { memoryEconomyText as t } from "../features/ct5/MemoryEconomy.strings.js";

/**
 * C16：会话里的记忆事件，一行低干扰的 <details>。收起时只说发生了
 * 什么；点开是真东西——注入事件给实际投递的索引文本，提取和保存
 * 给条目名和修订号。没变的轮次也留一行，免得用户以为记忆断了。
 */
export function MemoryEventLine({ event }: { readonly event: SessionMemoryEvent }) {
  const style = { fontSize: 12, color: "var(--text-tertiary)", margin: "2px 0 8px" } as const;
  const pre = {
    maxHeight: 320, overflow: "auto", whiteSpace: "pre-wrap", overflowWrap: "anywhere",
    padding: "10px 12px", border: "1px solid var(--border-subtle)", borderRadius: 10,
    background: "var(--surface-inset)", fontSize: 11.5, lineHeight: 1.6,
  } as const;

  if (event.kind === "injected") {
    const d = event.data;
    const shown = d.scopes.reduce((sum, s) => sum + s.entry_ids.length, 0);
    const quarantined = d.scopes.reduce((sum, s) => sum + s.quarantined_count, 0);
    const label = d.delivery === "none"
      ? t.eventInjectedNone
      : d.delivery === "delta"
        ? t.eventInjectedDelta(d.token_estimate)
        : t.eventInjected(d.scopes.length, shown, d.token_estimate);
    return (
      <details style={style} data-testid="memory-event-injected">
        <summary style={{ cursor: "pointer" }}>{label}{quarantined > 0 ? ` · ${t.eventQuarantined(quarantined)}` : ""}</summary>
        {d.scopes.map((s) => (
          <p key={s.scope_id} style={{ margin: "4px 0" }}>{t.scopeLine(s.name, s.entry_ids.length, s.entry_count)}</p>
        ))}
        {d.index_text.length > 0 && <pre style={pre}>{d.index_text}</pre>}
      </details>
    );
  }

  if (event.kind === "extracted") {
    const d = event.data;
    const action = (a: string): string => a === "created" ? t.actionCreated
      : a === "updated" ? t.actionUpdated
      : a === "deduplicated" ? t.actionDeduplicated
      : a === "rule_candidate" ? t.actionRuleCandidate : t.flagSuspicious;
    return (
      <details style={style} data-testid="memory-event-extracted">
        <summary style={{ cursor: "pointer" }}>
          {t.eventExtracted(d.created, d.updated)}{d.tombstoned > 0 ? ` · ${t.eventTombstoned(d.tombstoned)}` : ""}
        </summary>
        <ul style={{ margin: "4px 0", paddingLeft: 18 }}>
          {d.entries.map((e) => (
            <li key={`${e.entry_id}-${e.action}`}>{action(e.action)} · {e.title} r{e.revision}</li>
          ))}
        </ul>
      </details>
    );
  }

  const d = event.data;
  const action = d.action === "created" ? t.actionCreated
    : d.action === "updated" ? t.actionUpdated
    : d.action === "archived" ? t.actionArchived : t.actionForgotten;
  return <p style={style} data-testid="memory-event-saved">{t.eventSaved(action, d.title, d.revision)}</p>;
}
