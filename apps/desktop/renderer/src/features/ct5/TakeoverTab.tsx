import { useCallback, useEffect, useState } from "react";
import {
  memoryTakeoverResponseSchema,
  type MemoryTakeoverResponse,
  type MemoryTakeoverState,
  type MemoryTakeoverStatus,
} from "@nexuscore/contracts";
import { ct5ErrorMessage, ct5Request } from "./api.js";

/**
 * C10：接管状态页读活数据，不再是静态表。
 *
 * 以前这里是一张写死的矩阵，甚至写着「隔离 canary 实测」「MCP 未接入」
 * 这种早就过时的话——版本怎么变它都纹丝不动。现在状态由服务端从
 * 声明 + 本机 canary 记录 + 安装事实现推导，严格/兼容逐家可切，
 * 核验（零成本 / 模型 canary）直接在这里跑。
 */

const STATE_LABEL: Record<MemoryTakeoverState, string> = {
  full: "完整接管",
  limited: "有限接入",
  native_conflict: "原生记忆冲突",
  unsupported: "不支持",
  unauthorized: "未授权",
};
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
const CHECK_LABEL: Record<string, string> = {
  passed: "已证明",
  failed: "没通过",
  unverified: "未验证",
  blocked: "阻塞",
  not_applicable: "不适用",
};

const fetchImpl = (input: string, init?: RequestInit) => fetch(input, init);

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
          <h3 className="ct5-card-title">七家记忆接管</h3>
          <p className="ct5-policy-note">{error ?? "加载中…"}</p>
        </section>
      </div>
    );
  }

  const { settings, harnesses } = data;
  return (
    <div className="ct5-tab-body" data-testid="ct5-memory-takeover">
      <section className="ct5-card">
        <h3 className="ct5-card-title">七家记忆接管（活状态）</h3>
        <p className="ct5-policy-note">
          严格统一模式下，没证明原生记忆已关闭的执行器不会启动——不是它坏了，是接管还没证明。
          逐家切到兼容模式能跑，但会话会醒目标注「不符合唯一记忆保证」。完整接管必须本机跑过模型
          canary（预植原生记忆进不来、测试回合不双写），执行器一升级，旧证明自动作废。
        </p>
        <div style={{ display: "flex", gap: 12, flexWrap: "wrap", margin: "10px 0" }}>
          <label>
            默认模式{" "}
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
              <option value="strict">严格统一</option>
              <option value="compat">兼容</option>
            </select>
          </label>
          <label>
            记忆服务宕机时{" "}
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
              <option value="degrade">显式降级继续（不回退原生记忆）</option>
              <option value="block">阻止启动</option>
            </select>
          </label>
        </div>
        {error !== null && <p className="ct5-policy-note">{error}</p>}
        <div className="ct5-table-wrap">
          <table className="ct5-table">
            <thead>
              <tr>
                <th>执行器</th>
                <th>状态</th>
                <th>模式</th>
                <th>版本 / 核验</th>
                <th>操作</th>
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
            aria-label={`${h.harness} 模式`}
            onChange={(e) =>
              void act(`${h.harness}-mode`, () =>
                ct5Request(fetchImpl, "/api/v1/memory/takeover/settings", {
                  method: "PATCH",
                  body: { per_harness: { [h.harness]: e.target.value } },
                }),
              )
            }
          >
            <option value="strict">严格</option>
            <option value="compat">兼容</option>
          </select>
        </td>
        <td>
          {h.harness_version ?? "版本未知"}
          {h.verified_at !== null
            ? ` · canary ${h.verified_at.slice(0, 10)}`
            : h.stale_verification
              ? " · 升级过，旧 canary 已失效"
              : " · 没跑过 canary"}
        </td>
        <td>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            <button type="button" disabled={busy !== null} onClick={() => void verify("zero_cost")}>
              零成本核验
            </button>
            <button
              type="button"
              disabled={busy !== null}
              title="真跑两个模型回合，会花少量真额度"
              onClick={() => void verify("model_canary")}
            >
              {busy === `${h.harness}-model_canary` ? "canary 运行中…" : "模型 canary"}
            </button>
          </div>
        </td>
      </tr>
      {open && (
        <tr>
          <td colSpan={5}>
            <p style={{ margin: "4px 0 8px" }}>{h.summary}</p>
            <p className="ct5-policy-note" style={{ margin: "0 0 4px" }}>
              注入：{h.injection} · 隔离：{h.isolation} · 工具桥：{h.tool_channel}
              {h.disabled_switches.length > 0 && <> · 关闭开关：{h.disabled_switches.join("；")}</>}
            </p>
            <ul style={{ margin: "6px 0", paddingLeft: 18 }}>
              {h.checks.map((c) => (
                <li key={c.id} style={{ marginBottom: 4 }}>
                  <span className={`ct5-badge ct5-badge-${CHECK_TONE[c.status]}`}>{CHECK_LABEL[c.status]}</span>{" "}
                  <strong>{c.label}</strong>
                  {c.required_for_full ? "" : "（不挡完整接管，但挂着）"} — {c.detail}
                </li>
              ))}
            </ul>
            {h.next_steps.length > 0 && (
              <p className="ct5-policy-note">下一步：{h.next_steps.join("；")}</p>
            )}
          </td>
        </tr>
      )}
    </>
  );
}
