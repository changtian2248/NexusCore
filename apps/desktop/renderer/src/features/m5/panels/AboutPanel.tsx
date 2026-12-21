import { useEffect, useState } from "react";
import {
  ABOUT_SHORTCUTS,
  ABOUT_VERSION, m5Notes } from "../logic.js";
import {
  MEASURE_TARGET_P95_MS,
  runLocalPerfSelfTest,
  type LocalPerfSelfTestResult,
} from "../perf.js";
import { aboutText } from "./AboutPanel.strings.js";
import { commonText } from "../../../i18n/common.js";
import { fetchWithLocale } from "../../../i18n/locale.js";

interface BuildInfoView {
  version: string;
  commit: string | null;
  dirty: boolean | null;
  built_at: string;
  platform: string;
}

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
  // D19：版本和 commit 从服务端现读（它读安装包里的 build-info.json），
  // 不再靠前端硬编码一个 0.1.0。读不到就退回常量，并如实说开发构建。
  const [build, setBuild] = useState<BuildInfoView | null | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    fetchWithLocale("/api/v1/runtime")
      .then(async (response) => (response.ok ? ((await response.json()) as { build?: BuildInfoView | null }) : null))
      .then((body) => { if (alive) setBuild(body?.build ?? null); })
      .catch(() => { if (alive) setBuild(null); });
    return () => { alive = false; };
  }, []);

  const handleSelfTest = (): void => {
    setResult(runLocalPerfSelfTest(30));
  };

  return (
    <section className="m5-panel" aria-label={aboutText.aboutHelp}>
      <div className="m5-panel-head">
        <div>
          <h3 className="m5-panel-title">{aboutText.aboutHelp}</h3>
          <p className="m5-hint">{aboutText.versionInformationTheDataDirectory}</p>
        </div>
      </div>

      <div className="m5-card-grid">
        <article className="m5-card">
          <h4 className="m5-card-title">NexusCore {build?.version ?? ABOUT_VERSION}</h4>
          <p className="m5-text">
            {aboutText.aLocalFirstDesktopApp}
          </p>
          <p className="m5-hint">
            {aboutText.repositoryHttpsGithubComChangtian}
          </p>
          {build !== undefined && (
            <p className="m5-hint">
              {build === null || build.commit === null
                ? aboutText.buildDev
                : `${aboutText.buildLine(build.commit.slice(0, 12), build.built_at, build.platform)}${build.dirty ? aboutText.buildDirty : ""}`}
            </p>
          )}
          <p className="m5-hint">{aboutText.closeWindowStops}</p>
          <p className="m5-hint">
            {aboutText.theseDocumentPathsArePlain}
          </p>
        </article>

        <article className="m5-card">
          <h4 className="m5-card-title">{aboutText.dataDirectory}</h4>
          <p className="m5-text">{m5Notes.aboutDataDir}</p>
          <p className="m5-hint">
            {aboutText.theSettingsWorkspaceShowsLocal}
          </p>
        </article>
      </div>

      <article className="m5-card">
        <h4 className="m5-card-title">{aboutText.capabilityMatrixAndKnownLimitations}</h4>
        <ul className="m5-bullet-list">
          {m5Notes.knownLimits.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
        <p className="m5-hint">
          {aboutText.maintenanceDocumentsPlainTextPaths}
        </p>
      </article>

      <article className="m5-card">
        <div className="m5-card-head">
          <h4 className="m5-card-title">{aboutText.localPerformanceSelfTest}</h4>
          <button type="button" className="btn btn-primary btn-sm" onClick={handleSelfTest}>
            {aboutText.runTheLocalPerformanceSelf}
          </button>
        </div>
        <p className="m5-hint">
          {aboutText.times30RunsOfPurely}{MEASURE_TARGET_P95_MS}{aboutText.msThisIsOnlyA}
        </p>
        {result !== null && (
          <>
            <div className="m5-stat-grid">
              <div className="m5-stat">
                <span>{aboutText.iterations}</span>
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
                <span>{aboutText.targetP95}{result.targetMs}{`ms${commonText.closeParen}`}</span>
                <strong>{result.passed ? aboutText.passed : aboutText.overTarget}</strong>
              </div>
            </div>
            <p className={result.passed ? "m5-success-text" : "m5-warn-text"}>
              {result.passed
                ? aboutText.p95MsTheLocal(msLabel(result.p95), result.targetMs)
                : aboutText.p95MsNotMet(msLabel(result.p95), result.targetMs)}
            </p>
          </>
        )}
      </article>

      <article className="m5-card">
        <h4 className="m5-card-title">{aboutText.keyboardShortcuts}</h4>
        <p className="m5-hint">{aboutText.ctrlCmd15Switches}</p>
        <div className="m5-table-wrap">
          <table className="m5-table">
            <thead>
              <tr>
                <th>{aboutText.keyboardShortcuts}</th>
                <th>{aboutText.whatItDoes}</th>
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
        <h4 className="m5-card-title">{aboutText.themeSwitching}</h4>
        <p className="m5-text">{m5Notes.aboutTheme}</p>
      </article>
    </section>
  );
}
