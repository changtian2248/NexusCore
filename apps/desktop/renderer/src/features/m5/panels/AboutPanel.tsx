import { useState } from "react";
import {
  ABOUT_DATA_DIR_NOTE,
  ABOUT_KNOWN_LIMITS,
  ABOUT_SHORTCUTS,
  ABOUT_THEME_NOTE,
  ABOUT_VERSION,
} from "../logic.js";
import {
  MEASURE_TARGET_P95_MS,
  runLocalPerfSelfTest,
  type LocalPerfSelfTestResult,
} from "../perf.js";

function msLabel(value: number | null): string {
  return value === null ? "—" : `${value.toFixed(2)} ms`;
}

/**
 * 关于与帮助面板：
 * - NexusCore 版本 0.1.0、数据目录说明、能力矩阵与已知限制摘要（文档路径以文字给出，不外链）；
 * - 本地性能自测：连续 30 次纯本地逻辑计时，展示 P50/P95/Max/Mean 与是否 < 150ms（仅前端自测参考）；
 * - 快捷键说明（Ctrl+1..4）与主题切换说明（侧栏主题按钮）。
 */
export function AboutPanel() {
  const [result, setResult] = useState<LocalPerfSelfTestResult | null>(null);

  const handleSelfTest = (): void => {
    setResult(runLocalPerfSelfTest(30));
  };

  return (
    <section className="m5-panel" aria-label="关于与帮助">
      <div className="m5-panel-head">
        <div>
          <h3 className="m5-panel-title">关于与帮助</h3>
          <p className="m5-hint">版本信息、数据目录、已知限制、快捷键与本地性能自测。</p>
        </div>
      </div>

      <div className="m5-card-grid">
        <article className="m5-card">
          <h4 className="m5-card-title">NexusCore {ABOUT_VERSION}</h4>
          <p className="m5-text">
            本地优先的多执行器协作桌面应用（Tauri 2 桌面壳 + React 19 界面 + 本地 Fastify 服务 + 统一记忆引擎
            NexusMemory）。
          </p>
          <p className="m5-hint">
            仓库：https://github.com/changtian2248/NexusCore · 许可证：GPL-3.0
          </p>
          <p className="m5-hint">
            本文档路径仅为文字说明，不打开外部链接：docs/ROADMAP.md、docs/PRODUCT_DECISIONS.md、docs/BACKUP_SPEC.md。
          </p>
        </article>

        <article className="m5-card">
          <h4 className="m5-card-title">数据目录</h4>
          <p className="m5-text">{ABOUT_DATA_DIR_NOTE}</p>
          <p className="m5-hint">
            设置工作空间只读展示本机探测结果与公开路径；Profile / 槽位 / 备份 / 预算的编辑都只写入 NexusCore
            数据目录内。
          </p>
        </article>
      </div>

      <article className="m5-card">
        <h4 className="m5-card-title">能力矩阵与已知限制摘要</h4>
        <ul className="m5-bullet-list">
          {ABOUT_KNOWN_LIMITS.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
        <p className="m5-hint">
          维护文档（文字路径，不外链）：docs/DSH_VERSION_MATRIX.md、docs/NEXUSMEMORY_NM0_CAPABILITY_MATRIX.md、
          docs/VERIFICATION_M2.5.md、docs/VERIFICATION_CT5.md。
        </p>
      </article>

      <article className="m5-card">
        <div className="m5-card-head">
          <h4 className="m5-card-title">本地性能自测</h4>
          <button type="button" className="btn btn-primary btn-sm" onClick={handleSelfTest}>
            运行本地性能自测（30 次）
          </button>
        </div>
        <p className="m5-hint">
          连续 30 次纯本地逻辑组合（describeBudgetLedger / parseDismiss / formatBytes / shortcutWorkspace）计时，
          目标 P95 &lt; {MEASURE_TARGET_P95_MS}ms；仅作前端自测参考，正式测量由主控在真实浏览器中执行。
        </p>
        {result !== null && (
          <>
            <div className="m5-stat-grid">
              <div className="m5-stat">
                <span>迭代次数</span>
                <strong>{result.iterations}</strong>
              </div>
              <div className="m5-stat">
                <span>P50</span>
                <strong>{msLabel(result.p50)}</strong>
              </div>
              <div className="m5-stat">
                <span>P95</span>
                <strong>{msLabel(result.p95)}</strong>
              </div>
              <div className="m5-stat">
                <span>Max</span>
                <strong>{msLabel(result.max)}</strong>
              </div>
              <div className="m5-stat">
                <span>Mean</span>
                <strong>{msLabel(result.mean)}</strong>
              </div>
              <div className="m5-stat">
                <span>目标（P95 &lt; {result.targetMs}ms）</span>
                <strong>{result.passed ? "合格" : "超过目标"}</strong>
              </div>
            </div>
            <p className={result.passed ? "m5-success-text" : "m5-warn-text"}>
              {result.passed
                ? `P95 ${msLabel(result.p95)} < ${result.targetMs}ms：通过本地自测目标。`
                : `P95 ${msLabel(result.p95)} ≥ ${result.targetMs}ms：本次未达标，请复测或检查本机负载。`}
            </p>
          </>
        )}
      </article>

      <article className="m5-card">
        <h4 className="m5-card-title">快捷键</h4>
        <p className="m5-hint">Ctrl/Cmd+1..5 切换工作空间，Ctrl/Cmd+K 打开命令面板；焦点在可编辑控件内时不会抢占输入。</p>
        <div className="m5-table-wrap">
          <table className="m5-table">
            <thead>
              <tr>
                <th>快捷键</th>
                <th>作用</th>
              </tr>
            </thead>
            <tbody>
              {ABOUT_SHORTCUTS.map((item) => (
                <tr key={item.keys}>
                  <td className="m5-mono">{item.keys}</td>
                  <td>{item.label}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </article>

      <article className="m5-card">
        <h4 className="m5-card-title">主题切换</h4>
        <p className="m5-text">{ABOUT_THEME_NOTE}</p>
      </article>
    </section>
  );
}
