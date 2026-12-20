import { LogoMark, PlusIcon, ShellEvolutionIcon, ShellMissionIcon, ShellSearchIcon, ShellTeamIcon } from "../Icons.js";
import { zhCN } from "../../i18n/zh-CN.js";
import type { Workspace } from "./WorkspaceBar.js";

export function WelcomeView({ onNewSession, onNewTeam, onNewMission, onNavigate, onCommands }: {
  onNewSession: () => void;
  onNewTeam: () => void;
  onNewMission: () => void;
  onNavigate: (workspace: Workspace) => void;
  onCommands: () => void;
}) {
  const t = zhCN.shell;
  const entries = [
    { Icon: PlusIcon, title: t.startSession, eyebrow: "01 / SESSION", run: onNewSession },
    { Icon: ShellTeamIcon, title: t.startTeam, eyebrow: "02 / TEAM", run: onNewTeam },
    { Icon: ShellMissionIcon, title: t.startMission, eyebrow: "03 / MISSION", run: onNewMission },
    { Icon: ShellEvolutionIcon, title: t.browseMemory, eyebrow: "04 / CONTEXT", run: () => onNavigate("memory"), hint: t.memoryHint },
  ];
  return (
    <section className="nc-welcome" aria-labelledby="nc-welcome-title">
      <div className="nc-welcome-top"><span className="nc-eyebrow">NEXUSCORE / OPERATOR CONSOLE</span><span className="nc-clock"><i />{t.welcome}</span></div>
      <div className="nc-hero">
        <div className="nc-hero-copy">
          <div className="nc-orbit-mark" aria-hidden="true">
            <svg viewBox="0 0 280 220" fill="none">
              <ellipse cx="140" cy="110" rx="111" ry="37" transform="rotate(-28 140 110)" />
              <ellipse cx="140" cy="110" rx="83" ry="59" transform="rotate(36 140 110)" />
              <ellipse cx="140" cy="110" rx="106" ry="28" transform="rotate(82 140 110)" />
              <path d="m140 76 30 17v34l-30 17-30-17V93l30-17Z" className="nc-core-shell" />
              <path d="m140 90 17 10v20l-17 10-17-10v-20l17-10Z" className="nc-core-inner" />
              <circle cx="140" cy="110" r="6" className="nc-core-dot" />
              <circle cx="46" cy="73" r="4" className="nc-node" /><circle cx="223" cy="61" r="3.5" className="nc-node-violet" />
              <circle cx="205" cy="158" r="4" className="nc-node" /><circle cx="91" cy="176" r="2.5" className="nc-node-violet" />
              <path d="M26 188h45m138-157h42M33 44h22m176 133h18" className="nc-orbit-guide" />
              <path d="M69 30h32m108 151h29" className="nc-orbit-guide nc-orbit-short" />
            </svg>
            <span className="nc-orbit-label nc-orbit-label-a">N·01 / CORE</span><span className="nc-orbit-label nc-orbit-label-b">LOCAL / READY</span>
          </div>
          <span className="nc-kicker"><LogoMark size={17} /> CORE SYSTEM / 01</span>
          <h1 id="nc-welcome-title">{t.welcome}</h1>
          <p>{t.welcomeLead}</p>
          <button type="button" className="nc-quick-jump" onClick={onCommands}><ShellSearchIcon />{t.quickJump}<kbd>Ctrl K</kbd></button>
        </div>
        <div className="nc-welcome-aside" aria-hidden="true"><span>CONTROL</span><b>01</b><i /><span>LOCAL NODE</span><small>NX / 2025—</small></div>
      </div>
      <div className="nc-launch-grid">
        {entries.map(({ Icon, title, eyebrow, run, hint }) => (
          <button key={eyebrow} className="nc-launch-card" type="button" onClick={run}>
            <span className="nc-launch-index">{eyebrow}</span><span className="nc-launch-icon"><Icon /></span>
            <span className="nc-launch-title">{title}</span>{hint && <span className="nc-launch-hint">{hint}</span>}
            <span className="nc-launch-arrow" aria-hidden="true">↗</span>
          </button>
        ))}
      </div>
      <footer className="nc-welcome-footer"><span><LogoMark size={15} /> NEXUSCORE · {zhCN.app.tagline}</span><span>ONE CONSOLE / MANY EXECUTORS</span></footer>
    </section>
  );
}
