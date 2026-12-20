import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { AlertCircleIcon, AlertTriangleIcon, CheckIcon, GaugeIcon, InfoIcon, MessageSquareIcon, RefreshIcon, ShieldIcon, SparklesIcon, XIcon } from "../../components/Icons.js";
import { ct5ErrorMessage } from "./api.js";
import { ui } from "./strings.js";

export function ActivityIcon({ kind }: { kind: string }) {
  const Icon = /fail|error|exhaust|block/.test(kind) ? AlertTriangleIcon
    : kind.startsWith("decision") ? MessageSquareIcon
    : kind.startsWith("budget") ? GaugeIcon
    : kind.startsWith("review") ? ShieldIcon
    : /complete|success/.test(kind) ? CheckIcon
    : /wake|start/.test(kind) ? SparklesIcon
    : kind.startsWith("cycle") ? RefreshIcon : InfoIcon;
  return <span className={`ct5-activity${Icon === AlertTriangleIcon ? " is-warning" : ""}`}><Icon size={16} /></span>;
}

export function Retry({ message, retry }: { message: string; retry: () => void }) {
  return <div className="ct5-error-block" role="alert">
    <AlertCircleIcon size={16} /><span>{message}</span>
    <button type="button" className="btn btn-secondary btn-sm" onClick={retry}>{ui.retry}</button>
  </div>;
}

export function Loading({ children = ui.loading }: { children?: ReactNode }) {
  return <div className="ct5-loading" role="status"><span className="spinner spinner-sm" aria-hidden="true" />{children}</div>;
}

export function Notice({ notice, close }: { notice: { kind: string; message: string } | null; close: () => void }) {
  if (!notice) return null;
  return <div className={`ct5-notice ct5-notice-${notice.kind}`} role="status">
    <span>{notice.message}</span>
    <button type="button" className="btn btn-ghost btn-sm" aria-label={ui.dismiss} onClick={close}><XIcon size={14} /></button>
  </div>;
}

/** Each card owns its request generation. A retry never discards drafts in adjacent cards. */
export function useCardData<T>(load: () => Promise<T>) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const generation = useRef(0);
  const reload = useCallback(async () => {
    const current = ++generation.current;
    setLoading(true);
    setError(null);
    try {
      const value = await load();
      if (current === generation.current) setData(value);
    } catch (cause) {
      if (current === generation.current) setError(ct5ErrorMessage(cause));
    } finally {
      if (current === generation.current) setLoading(false);
    }
  }, [load]);
  useEffect(() => {
    void reload();
    return () => { generation.current++; };
  }, [reload]);
  return { data, setData, loading, error, reload };
}
