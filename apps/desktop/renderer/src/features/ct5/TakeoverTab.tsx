import { useCallback, useEffect, useState } from "react";
import {
  memoryTakeoverResponseSchema,
  type MemoryTakeoverResponse,
  type MemoryTakeoverState,
  type MemoryTakeoverStatus,
} from "@nexuscore/contracts";
import { ct5ErrorMessage, ct5Request } from "./api.js";
import { takeoverText } from "./TakeoverTab.strings.js";
import { commonText } from "../../i18n/common.js";
import { lazy } from "../../i18n/locale.js";
import { fetchWithLocale } from "../../i18n/locale.js";

/**
 * C10：接管状态页读活数据，不再是静态表。
 *
 * 以前这里是一张写死的矩阵，甚至写着「隔离 canary 实测」「MCP 未接入」
 * 这种早就过时的话——版本怎么变它都纹丝不动。现在状态由服务端从
 * 声明 + 本机 canary 记录 + 安装事实现推导，严格/兼容逐家可切，
 * 核验（零成本 / 模型 canary）直接在这里跑。
 */

const STATE_LABEL: Record<MemoryTakeoverState, string> = lazy(() => ({
  full: takeoverText.fullTakeover,
  limited: takeoverText.limitedIntegration,
  native_conflict: takeoverText.nativeMemoryConflict,
  unsupported: takeoverText.unsupported,
  unauthorized: takeoverText.notAuthorized,
}));
const STATE_TONE: Record<MemoryTakeoverState, string> = {
  full: "ok",
  limited: "warn",
  native_conflict: "bad",
  unsupported: "muted",
  unauthorized: "warn",
};
const CHECK_TONE: Record<string, string> = {
  passed: "ok",
  failed: "bad",
  unverified: "warn",
  blocked: "warn",
  not_applicable: "muted",
};
const CHECK_LABEL: Record<string, string> = lazy(() => ({
  passed: takeoverText.proven,
  failed: takeoverText.failed,
  unverified: takeoverText.unverified,
  blocked: takeoverText.blocked,
  not_applicable: takeoverText.notApplicable,
}));

const fetchImpl = (input: string, init?: RequestInit) => fetchWithLocale(input, init);

async function load(): Promise<MemoryTakeoverResponse> {
  const { body } = await ct5Request(fetchImpl, "/api/v1/memory/takeover");
  return memoryTakeoverResponseSchema.parse(body);
}

export function TakeoverTab() {
  const [data, setData] = useState<MemoryTakeoverResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setData(await load());
      setError(null);
    } catch (e) {
      setError(ct5ErrorMessage(e));
    }
  }, []);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const act = async (key: string, run: () => Promise<unknown>) => {
    setBusy(key);
    try {
      await run();
      await refresh();
    } catch (e) {
      setError(ct5ErrorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  if (data === null) {
    return (
      <div className="ct5-tab-body" data-testid="ct5-memory-takeover">
        <section className="ct5-card">
          <h3 className="ct5-card-title">{takeoverText.memoryTakeoverAcrossTheSeven}</h3>
          <p className="ct5-policy-note">{error ?? takeoverText.loading}</p>
        </section>
      </div>
    );
  }

  const { settings, harnesses } = data;
  return (
    <div className="ct5-tab-body" data-testid="ct5-memory-takeover">
      <section className="ct5-card">
        <h3 className="ct5-card-title">{takeoverText.memoryTakeoverAcrossTheSevenExecutorsLive}</h3>
        <p className="ct5-policy-note">
          {takeoverText.inStrictUnifiedModeAn}
        </p>
        <div style={{ display: "flex", gap: 12, flexWrap: "wrap", margin: "10px 0" }}>
          <label>
            {takeoverText.defaultMode}{" "}
            <select
              value={settings.default_mode}
              disabled={busy !== null}
              onChange={(e) =>
                void act("default", () =>
                  ct5Request(fetchImpl, "/api/v1/memory/takeover/settings", {
                    method: "PATCH",
                    body: { default_mode: e.target.value },
                  }),
                )
              }
            >
              <option value="strict">{takeoverText.strictUnified}</option>
              <option value="compat">{takeoverText.compatibility}</option>
            </select>
          </label>
          <label>
            {takeoverText.whenTheMemoryServiceIs}{" "}
            <select
              value={settings.outage_policy}
              disabled={busy !== null}
              onChange={(e) =>
                void act("outage", () =>
                  ct5Request(fetchImpl, "/api/v1/memory/takeover/settings", {
                    method: "PATCH",
                    body: { outage_policy: e.target.value },
                  }),
                )
              }
            >
              <option value="degrade">{takeoverText.continueExplicitlyDegradedNoFallback}</option>
              <option value="block">{takeoverText.blockStartup}</option>
            </select>
          </label>
        </div>
        {error !== null && <p className="ct5-policy-note">{error}</p>}
        <div className="ct5-table-wrap">
          <table className="ct5-table">
            <thead>
              <tr>
                <th>{takeoverText.executor}</th>
                <th>{takeoverText.status}</th>
                <th>{takeoverText.mode}</th>
                <th>{takeoverText.versionVerification}</th>
                <th>{takeoverText.actions}</th>
              </tr>
            </thead>
            <tbody>
              {harnesses.map((h) => (
                <HarnessRows
                  key={h.harness}
                  h={h}
                  busy={busy}
                  open={open === h.harness}
                  onToggle={() => setOpen(open === h.harness ? null : h.harness)}
                  act={act}
                />
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

function HarnessRows(props: {
  h: MemoryTakeoverStatus;
  busy: string | null;
  open: boolean;
  onToggle: () => void;
  act: (key: string, run: () => Promise<unknown>) => Promise<void>;
}) {
  const { h, busy, open, onToggle, act } = props;
  const verify = (kind: "zero_cost" | "model_canary") =>
    act(`${h.harness}-${kind}`, () =>
      ct5Request(fetchImpl, `/api/v1/memory/takeover/${h.harness}/verify`, {
        method: "POST",
        body: { kind },
        // 模型 canary 真跑两个回合，20 秒默认超时不够。
        timeoutMs: kind === "model_canary" ? 660_000 : 30_000,
      }),
    );
  return (
    <>
      <tr>
        <td className="ct5-mono">
          <button type="button" onClick={onToggle} style={{ background: "none", border: "none", cursor: "pointer", color: "inherit", font: "inherit", padding: 0 }}>
            {open ? "▾" : "▸"} {h.harness}
          </button>
        </td>
        <td>
          <span className={`ct5-badge ct5-badge-${STATE_TONE[h.state]}`}>{STATE_LABEL[h.state]}</span>
        </td>
        <td>
          <select
            value={h.mode}
            disabled={busy !== null}
            aria-label={takeoverText.mode2(h.harness)}
            onChange={(e) =>
              void act(`${h.harness}-mode`, () =>
                ct5Request(fetchImpl, "/api/v1/memory/takeover/settings", {
                  method: "PATCH",
                  body: { per_harness: { [h.harness]: e.target.value } },
                }),
              )
            }
          >
            <option value="strict">{takeoverText.strict}</option>
            <option value="compat">{takeoverText.compatibility}</option>
          </select>
        </td>
        <td>
          {h.harness_version ?? takeoverText.versionUnknown}
          {h.verified_at !== null
            ? ` · canary ${h.verified_at.slice(0, 10)}`
            : h.stale_verification
              ? takeoverText.upgradedTheOldCanaryNo
              : takeoverText.noCanaryRunYet}
        </td>
        <td>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            <button type="button" disabled={busy !== null} onClick={() => void verify("zero_cost")}>
              {takeoverText.zeroCostCheck}
            </button>
            <button
              type="button"
              disabled={busy !== null}
              title={takeoverText.runsTwoRealModelTurns}
              onClick={() => void verify("model_canary")}
            >
              {busy === `${h.harness}-model_canary` ? takeoverText.canaryRunning : takeoverText.modelCanary}
            </button>
          </div>
        </td>
      </tr>
      {open && (
        <tr>
          <td colSpan={5}>
            <p style={{ margin: "4px 0 8px" }}>{h.summary}</p>
            <p className="ct5-policy-note" style={{ margin: "0 0 4px" }}>
              {takeoverText.injection}{h.injection}{takeoverText.isolation}{h.isolation}{takeoverText.toolBridge}{h.tool_channel}
              {h.disabled_switches.length > 0 && <>{takeoverText.offSwitches}{h.disabled_switches.join(commonText.semi)}</>}
            </p>
            <ul style={{ margin: "6px 0", paddingLeft: 18 }}>
              {h.checks.map((c) => (
                <li key={c.id} style={{ marginBottom: 4 }}>
                  <span className={`ct5-badge ct5-badge-${CHECK_TONE[c.status]}`}>{CHECK_LABEL[c.status]}</span>{" "}
                  <strong>{c.label}</strong>
                  {c.required_for_full ? "" : takeoverText.doesnTBlockFullTakeover} — {c.detail}
                </li>
              ))}
            </ul>
            {h.next_steps.length > 0 && (
              <p className="ct5-policy-note">{takeoverText.nextStep}{h.next_steps.join(commonText.semi)}</p>
            )}
          </td>
        </tr>
      )}
    </>
  );
}
