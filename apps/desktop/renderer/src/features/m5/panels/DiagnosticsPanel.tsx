import { useCallback, useEffect, useState } from "react";
import type { M5ToastFn } from "../logic.js";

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

const STATUS_LABEL: Record<Check["status"], string> = {
  ok: "正常",
  warn: "留意",
  error: "有问题",
  unknown: "测不到",
};

const SOURCE_LABEL: Record<string, string> = {
  slot: "受管槽位",
  config: "你选的路径",
  path: "PATH",
  global_npm: "npm 全局",
  default_location: "官方默认位置",
  builtin: "内置",
  none: "没找到",
};

function sizeText(bytes: number | null): string {
  if (bytes === null) return "大小未知";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.round(bytes / 1024 / 1024)} MB`;
}

async function readJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  const body = (await response.json().catch(() => null)) as T & { error?: { message?: string; hint?: string } };
  if (!response.ok) {
    throw new Error([body?.error?.message, body?.error?.hint].filter(Boolean).join("。") || `HTTP ${response.status}`);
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

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const [diagnostics, install] = await Promise.all([
        readJson<Diagnostics>("/api/v1/install/diagnostics"),
        readJson<{ harnesses: OverviewItem[] }>("/api/v1/install/overview"),
      ]);
      setData(diagnostics);
      setOverview(install.harnesses);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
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
      onToast?.("success", "已经重新探测过一遍");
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
      onToast?.("success", "路径已登记，探测结果更新了");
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
    <section className="m5-panel" aria-label="环境诊断">
      <div className="m5-panel-head">
        <div>
          <h3 className="m5-panel-title">环境诊断</h3>
          <p className="m5-hint">
            这台机器的实测状态：随包 Node 和每个槽位合不合得来、执行器是怎么找到的、哪儿有问题该怎么修。
          </p>
        </div>
        <div>
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void rescan()}>
            复扫执行器
          </button>{" "}
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void checkUpdates()}>
            看有没有新版本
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
          正在实测环境…
        </p>
      )}
      {data !== null && (
        <>
          <article className="m5-card">
            <div className="m5-card-head">
              <h4 className="m5-card-title">机器</h4>
              <span className="m5-tag">
                {data.platform} {data.arch}
              </span>
            </div>
            <dl className="m5-kv">
              {data.checks.map((check) => (
                <div key={check.id}>
                  <dt>
                    {check.label} · {STATUS_LABEL[check.status]}
                  </dt>
                  <dd>
                    {check.detail}
                    {check.fix !== null && <span className="m5-hint"> 怎么修：{check.fix}</span>}
                  </dd>
                </div>
              ))}
            </dl>
          </article>

          <article className="m5-card">
            <div className="m5-card-head">
              <h4 className="m5-card-title">执行器是怎么找到的</h4>
            </div>
            <dl className="m5-kv">
              {data.harnesses
                .filter((harness) => harness.harness_id !== "mock")
                .map((harness) => (
                  <div key={harness.harness_id}>
                    <dt>
                      {harness.harness_id} · {harness.installed ? harness.version ?? "版本未知" : "没装"}
                    </dt>
                    <dd>
                      {harness.detection
                        ? `${SOURCE_LABEL[harness.detection.source] ?? harness.detection.source}${harness.detection.path ? `：${harness.detection.path}` : ""}。${harness.detection.reason}${harness.detection.external_home ? "。注意：数据目录在托管目录之外" : ""}`
                        : harness.unavailable_reason ?? "—"}
                    </dd>
                  </div>
                ))}
            </dl>
          </article>

          <article className="m5-card">
            <div className="m5-card-head">
              <h4 className="m5-card-title">槽位在随包 Node 上能不能活</h4>
            </div>
            {data.slots.length === 0 && <p className="m5-muted">还没装槽位。</p>}
            <dl className="m5-kv">
              {data.slots.map((slot) => (
                <div key={`${slot.harness_id}-${slot.slot_id}`}>
                  <dt>
                    {slot.harness_id} {slot.version ?? ""} · {sizeText(slot.size_bytes)}
                    {slot.locked ? " · 已锁定" : ""}
                  </dt>
                  <dd>
                    {slot.compatible === true ? "能跑" : slot.compatible === false ? "跑不了" : "未知"}：{slot.detail}{" "}
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={busy}
                      onClick={() => void toggleLock(slot.harness_id, slot.slot_id, !slot.locked)}
                    >
                      {slot.locked ? "解锁" : "锁定这个版本"}
                    </button>
                  </dd>
                </div>
              ))}
            </dl>
            {updates.length > 0 && (
              <dl className="m5-kv">
                {updates.map((update) => (
                  <div key={update.harness_id}>
                    <dt>{update.harness_id} 更新</dt>
                    <dd>{update.note}。NexusCore 不会自己升级，装新版本永远是你的动作。</dd>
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
                  <h4 className="m5-card-title">{item.name} 手动安装</h4>
                  <span className="m5-tag">{item.installed ? "已找到" : "还没找到"}</span>
                </div>
                <ol>
                  {item.manual_guide!.steps.map((step) => (
                    <li key={step}>{step}</li>
                  ))}
                </ol>
                <p className="m5-hint">
                  官方页面：
                  <a href={item.manual_guide!.url} target="_blank" rel="noreferrer">
                    {item.manual_guide!.url}
                  </a>
                </p>
                <label>
                  手选路径（{item.manual_guide!.pick}）
                  <input
                    className="m5-input"
                    value={picks[item.harness_id] ?? ""}
                    placeholder="把路径粘到这里"
                    onChange={(event) => setPicks({ ...picks, [item.harness_id]: event.target.value })}
                  />
                </label>{" "}
                <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void pick(item.harness_id)}>
                  登记这个路径
                </button>
              </article>
            ))}
        </>
      )}
    </section>
  );
}
