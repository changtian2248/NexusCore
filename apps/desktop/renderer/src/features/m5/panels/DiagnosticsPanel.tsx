import { useCallback, useEffect, useRef, useState } from "react";
import type { M5ToastFn } from "../logic.js";
import { commonText } from "../../../i18n/common.js";
import { fetchWithLocale } from "../../../i18n/locale.js";
import { diagnosticsText as t } from "./DiagnosticsPanel.strings.js";

/**
 * A10 环境诊断 + A11 手动引导。一页看清这台机器能不能跑 NexusCore 和
 * 每个槽位；手动三家在这里看官方引导、复扫、手选路径，不用手写 JSON。
 * 数据全来自服务端实测（/api/v1/install/diagnostics），界面不自己猜。
 */

interface Check {
  id: string;
  label: string;
  status: "ok" | "warn" | "error" | "unknown";
  detail: string;
  fix: string | null;
}

interface Detection {
  source: string;
  path: string | null;
  version_source: string | null;
  reason: string;
  executable: boolean | null;
  external_home?: boolean;
}

interface Diagnostics {
  generated_at: string;
  platform: string;
  arch: string;
  checks: Check[];
  slots: {
    harness_id: string;
    slot_id: string;
    version: string | null;
    engines: string | null;
    compatible: boolean | null;
    detail: string;
    size_bytes: number | null;
    locked: boolean;
  }[];
  harnesses: {
    harness_id: string;
    installed: boolean;
    version: string | null;
    detection: Detection | null;
    unavailable_reason: string | null;
  }[];
}

interface OverviewItem {
  harness_id: string;
  name: string;
  installed: boolean;
  manual_guide?: { url: string; steps: string[]; pick: string } | null;
}


function sizeText(bytes: number | null): string {
  if (bytes === null) return t.sizeUnknown;
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.round(bytes / 1024 / 1024)} MB`;
}

async function readJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetchWithLocale(path, init);
  const body = (await response.json().catch(() => null)) as T & { error?: { message?: string; hint?: string } };
  if (!response.ok) {
    throw new Error([body?.error?.message, body?.error?.hint].filter(Boolean).join(commonText.period) || `HTTP ${response.status}`);
  }
  return body;
}

export function DiagnosticsPanel({
  refreshNonce,
  onToast,
}: {
  readonly refreshNonce: number;
  readonly onToast?: M5ToastFn | undefined;
}) {
  const [data, setData] = useState<Diagnostics | null>(null);
  const [overview, setOverview] = useState<OverviewItem[]>([]);
  const [updates, setUpdates] = useState<{ harness_id: string; note: string; update_available: boolean }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [picks, setPicks] = useState<Record<string, string>>({});
  const loadSeqRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
    };
  }, []);

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setBusy(true);
    try {
      const [diagnostics, install] = await Promise.all([
        readJson<Diagnostics>("/api/v1/install/diagnostics"),
        readJson<{ harnesses: OverviewItem[] }>("/api/v1/install/overview"),
      ]);
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setData(diagnostics);
      setOverview(install.harnesses);
      setError(null);
    } catch (cause) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshNonce]);

  const rescan = async (): Promise<void> => {
    setBusy(true);
    try {
      await readJson("/api/v1/install/rescan", { method: "POST" });
      await load();
      onToast?.("success", t.rescanned);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    }
  };

  const pick = async (harness: string): Promise<void> => {
    const path = (picks[harness] ?? "").trim();
    if (path === "") return;
    setBusy(true);
    try {
      await readJson("/api/v1/install/manual-path", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ harness, path }),
      });
      await load();
      onToast?.("success", t.pathRegistered);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    }
  };

  const checkUpdates = async (): Promise<void> => {
    setBusy(true);
    try {
      const body = await readJson<{ updates: typeof updates }>("/api/v1/install/updates");
      setUpdates(body.updates);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const toggleLock = async (harness: string, slot: string, locked: boolean): Promise<void> => {
    setBusy(true);
    try {
      await readJson(`/api/v1/slots/${encodeURIComponent(harness)}/${encodeURIComponent(slot)}/lock`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ locked }),
      });
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    }
  };

  return (
    <section className="m5-panel" aria-label={t.title}>
      <div className="m5-panel-head">
        <div>
          <h3 className="m5-panel-title">{t.title}</h3>
          <p className="m5-hint">
            {t.hint}
          </p>
        </div>
        <div>
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void rescan()}>
            {t.rescan}
          </button>{" "}
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void checkUpdates()}>
            {t.checkUpdates}
          </button>
        </div>
      </div>
      {error !== null && (
        <p className="m5-error" role="alert">
          {error}
        </p>
      )}
      {data === null && error === null && (
        <p className="m5-muted" role="status">
          {t.measuring}
        </p>
      )}
      {data !== null && (
        <>
          <article className="m5-card">
            <div className="m5-card-head">
              <h4 className="m5-card-title">{t.machine}</h4>
              <span className="m5-tag">
                {data.platform} {data.arch}
              </span>
            </div>
            <dl className="m5-kv">
              {data.checks.map((check) => (
                <div key={check.id}>
                  <dt>
                    {check.label} · {t.status[check.status]}
                  </dt>
                  <dd>
                    {check.detail}
                    {check.fix !== null && <span className="m5-hint">{t.howToFix(check.fix)}</span>}
                  </dd>
                </div>
              ))}
            </dl>
          </article>

          <article className="m5-card">
            <div className="m5-card-head">
              <h4 className="m5-card-title">{t.howFound}</h4>
            </div>
            <dl className="m5-kv">
              {data.harnesses
                .filter((harness) => harness.harness_id !== "mock")
                .map((harness) => (
                  <div key={harness.harness_id}>
                    <dt>
                      {harness.harness_id} · {harness.installed ? harness.version ?? t.versionUnknown : t.notInstalled}
                    </dt>
                    <dd>
                      {harness.detection
                        ? t.detection(t.source[harness.detection.source] ?? harness.detection.source, harness.detection.path, harness.detection.reason, harness.detection.external_home === true)
                        : harness.unavailable_reason ?? "—"}
                    </dd>
                  </div>
                ))}
            </dl>
          </article>

          <article className="m5-card">
            <div className="m5-card-head">
              <h4 className="m5-card-title">{t.slotsTitle}</h4>
            </div>
            {data.slots.length === 0 && <p className="m5-muted">{t.noSlots}</p>}
            <dl className="m5-kv">
              {data.slots.map((slot) => (
                <div key={`${slot.harness_id}-${slot.slot_id}`}>
                  <dt>
                    {slot.harness_id} {slot.version ?? ""} · {sizeText(slot.size_bytes)}
                    {slot.locked ? t.locked : ""}
                  </dt>
                  <dd>
                    {slot.compatible === true ? t.canRun : slot.compatible === false ? t.cantRun : t.unknown}{commonText.colon}{slot.detail}{" "}
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={busy}
                      onClick={() => void toggleLock(slot.harness_id, slot.slot_id, !slot.locked)}
                    >
                      {slot.locked ? t.unlock : t.lockVersion}
                    </button>
                  </dd>
                </div>
              ))}
            </dl>
            {updates.length > 0 && (
              <dl className="m5-kv">
                {updates.map((update) => (
                  <div key={update.harness_id}>
                    <dt>{t.updates(update.harness_id)}</dt>
                    <dd>{t.updateNote(update.note)}</dd>
                  </div>
                ))}
              </dl>
            )}
          </article>

          {overview
            .filter((item) => item.manual_guide)
            .map((item) => (
              <article className="m5-card" key={item.harness_id}>
                <div className="m5-card-head">
                  <h4 className="m5-card-title">{t.manualInstall(item.name)}</h4>
                  <span className="m5-tag">{item.installed ? t.found : t.notFoundYet}</span>
                </div>
                <ol>
                  {item.manual_guide!.steps.map((step) => (
                    <li key={step}>{step}</li>
                  ))}
                </ol>
                <p className="m5-hint">
                  {t.officialPage}
                  <a href={item.manual_guide!.url} target="_blank" rel="noreferrer">
                    {item.manual_guide!.url}
                  </a>
                </p>
                <label>
                  {t.pickPath(item.manual_guide!.pick)}
                  <input
                    className="m5-input"
                    value={picks[item.harness_id] ?? ""}
                    placeholder={t.pastePath}
                    onChange={(event) => setPicks({ ...picks, [item.harness_id]: event.target.value })}
                  />
                </label>{" "}
                <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void pick(item.harness_id)}>
                  {t.registerPath}
                </button>
              </article>
            ))}
        </>
      )}
    </section>
  );
}
