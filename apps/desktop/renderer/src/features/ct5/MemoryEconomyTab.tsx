import { useCallback, useEffect, useRef, useState } from "react";
import type { MemoryEconomy, MemoryViewEdit } from "@nexuscore/contracts";
import { ct5Api, ct5ErrorMessage } from "./api.js";
import { formatTime, formatTokenCount } from "./logic.js";
import { memoryEconomyText as t } from "./MemoryEconomy.strings.js";

/**
 * C16 经济账 + C15 视图手改。估计和真账分开摆：注入 Token 是按家
 * 校准的估计，后台成本与缓存来自预算账本收据。「没用过」只列候选，
 * 归档哪些用户勾；手改的 Markdown 视图在这里显式导入或丢弃，
 * 同步本身永远不碰它们。
 */

type NotifyFn = (kind: "success" | "error" | "info" | "warning", message: string) => void;

export function MemoryEconomyTab({ scopeId, onNotify }: { readonly scopeId: string; readonly onNotify: NotifyFn }) {
  const [economy, setEconomy] = useState<MemoryEconomy | null>(null);
  const [edits, setEdits] = useState<MemoryViewEdit[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const loadSeqRef = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setError(null);
    try {
      const [next, viewEdits] = await Promise.all([ct5Api.memoryEconomy(scopeId), ct5Api.listViewEdits(scopeId)]);
      if (seq !== loadSeqRef.current) return;
      setEconomy(next);
      setEdits(viewEdits);
      setSelected(new Set());
    } catch (e) {
      if (seq !== loadSeqRef.current) return;
      setError(ct5ErrorMessage(e));
    }
  }, [scopeId]);

  useEffect(() => { void load(); }, [load]);

  const archive = async (): Promise<void> => {
    setBusy(true);
    try {
      const result = await ct5Api.archiveEntries(scopeId, [...selected]);
      onNotify("success", t.archivedResult(result.archived.length, result.skipped.length));
      await load();
    } catch (e) {
      onNotify("error", ct5ErrorMessage(e));
    } finally { setBusy(false); }
  };

  const resolve = async (edit: MemoryViewEdit, action: "import" | "discard"): Promise<void> => {
    setBusy(true);
    try {
      await ct5Api.resolveViewEdit(
        scopeId, edit.entry_id, action,
        action === "import" && edit.current_revision !== null ? edit.current_revision : undefined,
      );
      onNotify("success", t.editResolved);
      await load();
    } catch (e) {
      onNotify("error", ct5ErrorMessage(e));
    } finally { setBusy(false); }
  };

  if (economy === null) {
    return (
      <div className="ct5-tab-body" data-testid="ct5-memory-economy">
        <section className="ct5-card">
          <h3 className="ct5-card-title">{t.title}</h3>
          <p className="ct5-policy-note">{error ?? t.loading}</p>
        </section>
      </div>
    );
  }

  const unused = economy.entries.filter((e) => economy.unused_entry_ids.includes(e.entry_id));
  const kindLabel = (kind: string): string => kind === "extract" ? t.extract : kind === "dream" ? t.dream : t.unknownKind;

  return (
    <div className="ct5-tab-body" data-testid="ct5-memory-economy">
      <section className="ct5-card">
        <div className="ct5-card-head">
          <h3 className="ct5-card-title">{t.title}</h3>
          <button type="button" disabled={busy} onClick={() => void load()}>{t.refresh}</button>
        </div>
        <p className="ct5-policy-note">{t.note}</p>
        {error !== null && <p className="ct5-error" role="alert">{error}</p>}
        {economy.harnesses.length === 0 ? <p className="ct5-muted">{t.noTurns}</p> : (
          <div className="ct5-table-wrap">
            <table className="ct5-table">
              <thead><tr>
                <th>{t.harness}</th><th>{t.turns}</th><th>{t.deliveries}</th><th>{t.bytes}</th>
                <th>{t.tokenEstimate}</th><th>{t.cache}</th><th>{t.retrieval}</th>
              </tr></thead>
              <tbody>
                {economy.harnesses.map((h) => (
                  <tr key={h.harness}>
                    <td>{h.harness}<div className="ct5-muted">{h.token_estimate_note}</div></td>
                    <td>{h.turns}</td>
                    <td>{h.deliveries.full}/{h.deliveries.delta}/{h.deliveries.none}</td>
                    <td>{h.injected_bytes}</td>
                    <td>{formatTokenCount(h.injected_token_estimate)}</td>
                    <td>{h.cache_read_tokens === null && h.cache_write_tokens === null
                      ? t.cacheUnknown
                      : `${h.cache_read_tokens === null ? "—" : formatTokenCount(h.cache_read_tokens)} / ${h.cache_write_tokens === null ? "—" : formatTokenCount(h.cache_write_tokens)}`}</td>
                    <td>{h.retrieval_median_ms === null ? t.noSample : `${h.retrieval_median_ms.toFixed(1)} ms (${h.retrieval_calls})`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <h4 className="ct5-card-title">{t.background}</h4>
        <p className="ct5-muted">
          {t.receipts(economy.background.receipts, formatTokenCount(economy.background.settled_tokens), formatTokenCount(economy.background.reserved_tokens))}
          {economy.background.by_kind.map((k) => ` · ${t.byKind(kindLabel(k.kind), k.receipts, formatTokenCount(k.settled_tokens))}`).join("")}
        </p>
        <p className="ct5-muted">{t.quarantined(economy.quarantined_count, economy.conflict_count)}</p>
      </section>

      <section className="ct5-card">
        <h3 className="ct5-card-title">{t.unusedTitle}</h3>
        <p className="ct5-policy-note">{t.unusedNote}</p>
        {unused.length === 0 ? <p className="ct5-muted">{t.unusedNone}</p> : (
          <>
            {unused.map((e) => (
              <label key={e.entry_id} className="ct5-check" style={{ display: "flex", gap: 8, padding: "4px 0" }}>
                <input
                  type="checkbox"
                  checked={selected.has(e.entry_id)}
                  onChange={(event) => setSelected((old) => {
                    const next = new Set(old);
                    if (event.target.checked) next.add(e.entry_id); else next.delete(e.entry_id);
                    return next;
                  })}
                />
                <span>{e.title} <span className="ct5-muted">{t.injectedTimes(e.injected_count, formatTokenCount(e.injected_token_estimate))}</span></span>
              </label>
            ))}
            <button type="button" disabled={busy || selected.size === 0} onClick={() => void archive()}>
              {t.archiveSelected(selected.size)}
            </button>
          </>
        )}
        <h4 className="ct5-card-title">{t.entriesTitle}</h4>
        <div className="ct5-table-wrap">
          <table className="ct5-table">
            <tbody>
              {economy.entries.map((e) => (
                <tr key={e.entry_id}>
                  <td>{e.title}{e.flags.includes("conflict") && <span className="ct5-badge ct5-badge-warn">{t.flagConflict}</span>}
                    {e.flags.includes("suspicious") && <span className="ct5-badge ct5-badge-bad">{t.flagSuspicious}</span>}</td>
                  <td className="ct5-muted">{t.entryRow(e.injected_count, e.cited_count, e.last_used_at === null ? t.never : formatTime(e.last_used_at))}</td>
                  <td className="ct5-muted">{formatTokenCount(e.injected_token_estimate)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="ct5-card">
        <h3 className="ct5-card-title">{t.viewEditsTitle}</h3>
        <p className="ct5-policy-note">{t.viewEditsNote}</p>
        {edits.length === 0 ? <p className="ct5-muted">{t.viewEditsNone}</p> : edits.map((edit) => (
          <div key={edit.entry_id} style={{ borderTop: "1px solid var(--border-subtle)", paddingTop: 10 }}>
            <p className="ct5-muted">{edit.path}</p>
            {edit.current_revision === null && <p className="ct5-error">{t.entryGone}</p>}
            {!edit.parseable && edit.current_revision !== null && <p className="ct5-error">{t.unparseable}</p>}
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
              <div>
                <h4 className="ct5-card-title">{t.currentVersion}{edit.current_revision !== null ? ` (r${edit.current_revision})` : ""}</h4>
                <pre className="ct5-pre">{edit.current_body_md ?? "—"}</pre>
              </div>
              <div>
                <h4 className="ct5-card-title">{t.editedVersion}</h4>
                <pre className="ct5-pre">{edit.edited_body_md}</pre>
              </div>
            </div>
            <div className="ct5-check-row" style={{ marginTop: 8 }}>
              <button
                type="button"
                disabled={busy || edit.current_revision === null || !edit.parseable}
                onClick={() => void resolve(edit, "import")}
              >{t.importEdit}</button>
              <button type="button" disabled={busy} onClick={() => void resolve(edit, "discard")}>{t.discardEdit}</button>
            </div>
          </div>
        ))}
      </section>
    </div>
  );
}
