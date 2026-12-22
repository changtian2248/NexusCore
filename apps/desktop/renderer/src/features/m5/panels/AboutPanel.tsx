import { LogoMark } from "../../../components/Icons.js";
import { useEffect, useState } from "react";
import {
  ABOUT_SHORTCUTS,
  ABOUT_VERSION, m5Notes } from "../logic.js";
import { deskText } from "../../desk/strings.js";
import { OPEN_WIZARD_EVENT } from "../OnboardingWizard.js";
import { aboutText } from "./AboutPanel.strings.js";
import { fetchWithLocale } from "../../../i18n/locale.js";

interface BuildInfoView {
  version: string;
  commit: string | null;
  dirty: boolean | null;
  built_at: string;
  platform: string;
}

/**
 * 关于与帮助面板：
 * - 版本和 commit 从服务端读、数据目录说明、能力矩阵与已知限制摘要（文档路径以文字给出，不外链）；
 * - 性能指向真测量记录（假的 30 次格式化自测 D13 删了），向导能从这里重开；
 * - 快捷键说明（Ctrl+1..6，工作台占 1）与主题切换说明（侧栏主题按钮）。
 */
export function AboutPanel() {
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
          <h4 className="m5-card-title m5-about-brand"><LogoMark size={32} /> NexusCore {build?.version ?? ABOUT_VERSION}</h4>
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
          <h4 className="m5-card-title">{deskText.wizard.perfHeading}</h4>
          <button type="button" className="btn btn-secondary btn-sm"
            onClick={() => window.dispatchEvent(new Event(OPEN_WIZARD_EVENT))}>
            {deskText.wizard.reopen}
          </button>
        </div>
        <p className="m5-hint">{deskText.wizard.perfNote}</p>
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
