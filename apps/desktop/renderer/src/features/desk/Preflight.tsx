/**
 * B16 发送前预飞 + D4 上下文占用，挂在输入框上。
 *
 * 预飞不进工作台页签：它回答的是「这一条发出去大概喂多少」，
 * 离开草稿就没意义了。估算标估算，上轮实际做锚，误差事后看得到。
 * 上下文占用这家没报就写未知，不拿估算除以一个猜的窗口编百分比。
 */
import { useState } from "react";
import { toApiError } from "../../lib/api.js";
import { deskApi, type Preflight } from "./api.js";
import { barWidth, compact, full, percent } from "./logic.js";
import { deskText as t } from "./strings.js";
import { Tag } from "./ui.js";

const COLORS = ["var(--accent)", "var(--desk-pulse)", "var(--tone-teal)", "var(--tone-violet)", "var(--tone-lime)", "var(--tone-rose)"];

export function PreflightView({ data, accuracy, onReduce, onClose }: {
  data: Preflight;
  accuracy: Array<{ estimate_id: string; estimated: number; actual_input: number | null; error_ratio: number | null }>;
  onReduce?: () => void; onClose?: () => void;
}) {
  const parts = Object.entries(data.components).filter(([, v]) => v > 0);
  const total = Math.max(1, data.estimated_input_tokens);
  return (
    <section className="preflight" aria-label={t.preflight.title} data-testid="preflight">
      <header className="preflight-head">
        <span className="desk-meta">{t.preflight.estimate}</span>
        <b title={full(data.estimated_input_tokens)}>{compact(data.estimated_input_tokens)}</b>
        <Tag tone="warn">{t.preflight.isEstimate}</Tag>
        {data.over_threshold && <Tag tone="bad">{t.preflight.overThreshold(compact(data.threshold_tokens))}</Tag>}
        <span className="desk-push" />
        {data.over_threshold && onReduce && (
          <button type="button" className="btn btn-secondary btn-sm" onClick={onReduce}>{t.preflight.reduceMemory}</button>
        )}
        {onClose && <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>{t.preflight.close}</button>}
      </header>
      <div className="preflight-bar" role="img"
        aria-label={parts.map(([k, v]) => `${t.preflight.components[k] ?? k} ${full(v)}`).join("; ")}>
        {parts.map(([k, v], i) => (
          <i key={k} style={{ width: `${barWidth(v, total)}%`, background: COLORS[i % COLORS.length] }} />
        ))}
      </div>
      <ul className="preflight-legend">
        {parts.map(([k, v], i) => (
          <li key={k}><i style={{ background: COLORS[i % COLORS.length] }} />
            {t.preflight.components[k] ?? k} <b title={full(v)}>{compact(v)}</b></li>
        ))}
      </ul>
      <p className="desk-meta">
        {data.last_actual?.input_tokens
          ? `${t.preflight.lastActual(full(data.last_actual.input_tokens))}${data.last_actual.cache_hit_rate !== null ? ` · ${t.preflight.cacheHit(percent(data.last_actual.cache_hit_rate))}` : ""}`
          : t.preflight.noActual}
      </p>
      {data.pools.length > 0 && (
        <p className="desk-meta"><b>{t.preflight.pools}</b> · {data.pools.map((p) =>
          `${p.name} ${p.remaining === null ? t.preflight.noCap : t.preflight.remaining(compact(p.remaining))}`).join(" · ")}</p>
      )}
      <p className="desk-meta"><b>{t.preflight.context}</b> · {t.preflight.contextUnknown}</p>
      {accuracy.length > 0 && (
        <details className="desk-raw">
          <summary>{t.preflight.accuracy}</summary>
          <ul className="desk-rows is-tight">
            {accuracy.slice(0, 6).map((a) => (
              <li key={a.estimate_id}><span className="desk-meta">
                {a.actual_input
                  ? t.preflight.accuracyRow(compact(a.estimated), compact(a.actual_input),
                      a.error_ratio === null ? "—" : a.error_ratio.toFixed(2))
                  : t.preflight.accuracyPending(compact(a.estimated))}</span></li>
            ))}
          </ul>
        </details>
      )}
      {data.attachment_note && <p className="desk-meta">{data.attachment_note}</p>}
      <p className="desk-meta">{data.note}</p>
    </section>
  );
}

export function PreflightButton({ sessionId, draft, attachmentIds = [] }: { sessionId: string; draft: string; attachmentIds?: readonly string[] }) {
  const [data, setData] = useState<Preflight | null>(null);
  const [accuracy, setAccuracy] = useState<Array<{ estimate_id: string; estimated: number; actual_input: number | null; error_ratio: number | null }>>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (reduce = false) => {
    setBusy(true); setError(null);
    try {
      const [pre, acc] = await Promise.all([
        deskApi.preflight(sessionId, draft, reduce, attachmentIds),
        deskApi.preflightAccuracy(sessionId).catch(() => ({ items: [] })),
      ]);
      setData(pre); setAccuracy(acc.items);
    } catch (cause) { setError(toApiError(cause).message); }
    finally { setBusy(false); }
  };
  return (
    <>
      <button type="button" className="chip" disabled={busy} title={t.preflight.buttonTitle}
        onClick={() => (data ? setData(null) : void run())}>
        {busy ? t.preflight.estimating : t.preflight.button}
      </button>
      {error && <span className="desk-meta tone-bad" role="alert">{error}</span>}
      {data && (
        <span className="preflight-pop">
          <PreflightView data={data} accuracy={accuracy}
            onReduce={() => void run(true)} onClose={() => setData(null)} />
        </span>
      )}
    </>
  );
}
