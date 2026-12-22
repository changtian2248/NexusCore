/** 工作台共用小件：数据加载（空/断线分开）、卡片、条形图、状态签。 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { commonText } from "../../i18n/common.js";
import { toApiError } from "../../lib/api.js";
import { deskText as t } from "./strings.js";
import { barWidth, compact, full } from "./logic.js";

export interface Load<T> {
  data: T | null; error: string | null; loading: boolean; reload: () => Promise<void>;
}
/**
 * 读一份数据。失败保留旧数据并明说错误——空列表和断线必须长得不一样（D13），
 * 所以 error 从不被吞成空数组。
 */
export function useLoad<T>(fetcher: () => Promise<T>, deps: readonly unknown[] = [], pollMs?: number): Load<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const seqRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      seqRef.current += 1;
    };
  }, []);
  const reload = useCallback(async () => {
    const seq = ++seqRef.current;
    try {
      const next = await fetcherRef.current();
      if (!mountedRef.current || seq !== seqRef.current) return;
      setData(next); setError(null);
    } catch (cause) {
      if (!mountedRef.current || seq !== seqRef.current) return;
      const e = toApiError(cause);
      setError(e.hint ? `${e.message}${commonText.openParen}${e.hint}${commonText.closeParen}` : e.message);
    } finally {
      if (mountedRef.current && seq === seqRef.current) setLoading(false);
    }
  }, []);
  useEffect(() => { setLoading(true); void reload(); }, [reload, ...deps]);
  useEffect(() => {
    if (!pollMs) return;
    const timer = setInterval(() => { if (!document.hidden) void reload(); }, pollMs);
    return () => clearInterval(timer);
  }, [reload, pollMs]);
  return { data, error, loading, reload };
}

export function PanelState({ load, children }: { load: Load<unknown>; children: ReactNode }) {
  return (
    <>
      {load.error !== null && (
        <div className="desk-error" role="alert">
          <span>{t.common.failed(load.error)}</span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void load.reload()}>{t.common.retry}</button>
        </div>
      )}
      {/* 没数据就不渲染内容区：断线只剩错误条，不会和空状态长一个样。
          有旧数据时内容照常摆，错误条在上面明说刷新没成。 */}
      {load.data === null
        ? (load.error === null
          ? <div className="desk-skeleton" role="status" aria-label={t.common.loading}><i /><i /><i /></div>
          : null)
        : children}
    </>
  );
}

export function Card({ title, sub, action, children, span }: {
  title?: string | undefined; sub?: string | undefined; action?: ReactNode; children: ReactNode; span?: boolean;
}) {
  return (
    <section className={`desk-card${span ? " is-span" : ""}`}>
      {(title || action) && (
        <header className="desk-card-head">
          <div>{title && <h3>{title}</h3>}{sub && <p>{sub}</p>}</div>
          {action}
        </header>
      )}
      {children}
    </section>
  );
}

export function Stat({ label, value, note, tone, onClick, actionLabel, icon }: {
  icon?: ReactNode;
  label: string; value: string; note?: string | undefined; tone?: "warn" | "bad" | "ok" | undefined;
  onClick?: () => void; actionLabel?: string;
}) {
  const body = (
    <>
      <span className="desk-stat-label">{label}{icon && <span className="desk-stat-icon" aria-hidden="true">{icon}</span>}</span>
      <span className="desk-stat-value">{value}</span>
      {note && <span className="desk-stat-note">{note}</span>}
      {actionLabel && <span className="desk-stat-action">{actionLabel} →</span>}
    </>
  );
  return onClick
    ? <button type="button" className={`desk-stat is-clickable${tone ? ` tone-${tone}` : ""}`} onClick={onClick}>{body}</button>
    : <div className={`desk-stat${tone ? ` tone-${tone}` : ""}`}>{body}</div>;
}

export const Tag = ({ children, tone }: { children: ReactNode; tone?: string | undefined }) =>
  <span className={`desk-tag${tone ? ` tone-${tone}` : ""}`}>{children}</span>;

export const Empty = ({ children }: { children: ReactNode }) =>
  <p className="desk-empty">{children}<span>{t.common.emptyVsOffline}</span></p>;

/** 横条：橙色脉冲线只用在最大值那一条上，其余克制。 */
export function Bars({ rows, unit }: {
  rows: Array<{ key: string; label: string; value: number; note?: string }>; unit?: string;
}) {
  const max = Math.max(0, ...rows.map((r) => r.value));
  if (rows.length === 0) return <p className="desk-empty">{t.common.none}</p>;
  return (
    <ul className="desk-bars">
      {rows.map((row) => (
        <li key={row.key}>
          <span className="desk-bar-label" title={row.label}>{row.label}</span>
          <span className="desk-bar-track">
            <i className={row.value === max && max > 0 ? "is-max" : undefined} style={{ width: `${barWidth(row.value, max)}%` }} />
          </span>
          <span className="desk-bar-value" title={full(row.value)}>{compact(row.value)}{unit ? ` ${unit}` : ""}</span>
          {row.note && <span className="desk-bar-note">{row.note}</span>}
        </li>
      ))}
    </ul>
  );
}

/** 每日柱：真实日期轴，缺的日子就是 0，不插值。 */
export function DayColumns({ days, rows }: { days: number; rows: Array<{ day: string; tokens: number; calls: number }> }) {
  const byDay = new Map(rows.map((r) => [r.day, r]));
  const cols: Array<{ day: string; tokens: number; calls: number }> = [];
  const today = new Date();
  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date(today.getTime() - i * 86_400_000);
    const key = d.toISOString().slice(0, 10);
    cols.push(byDay.get(key) ?? { day: key, tokens: 0, calls: 0 });
  }
  const max = Math.max(0, ...cols.map((c) => c.tokens));
  return (
    <div className="desk-columns" role="img" aria-label={cols.map((c) => `${c.day} ${full(c.tokens)}`).join("; ")}>
      {cols.map((c) => (
        <span key={c.day} className="desk-column" title={`${c.day} · ${full(c.tokens)} token · ${c.calls}`}>
          <i className={c.tokens === max && max > 0 ? "is-max" : undefined}
            style={{ height: `${c.tokens === 0 ? 2 : Math.max(6, barWidth(c.tokens, max))}%` }} />
          <em>{c.day.slice(8)}</em>
        </span>
      ))}
    </div>
  );
}

export function RawFields({ value }: { value: unknown }) {
  return (
    <details className="desk-raw">
      <summary>{t.common.raw}</summary>
      <pre>{JSON.stringify(value, null, 2)}</pre>
    </details>
  );
}
