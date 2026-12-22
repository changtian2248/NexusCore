import { useEffect, type KeyboardEvent as ReactKeyEvent, type ReactNode } from "react";
import { lazy, fmt, copy  } from "../../i18n/index.js";
import {
  LayersIcon, MessageSquareIcon, ShellDeskIcon, ShellEvolutionIcon, ShellMissionIcon,
  ShellPackIcon, ShellSearchIcon, ShellSettingsIcon,
} from "../Icons.js";

const t = lazy(() => copy.shell); // 模块级抄会冻住语言
export const pages = [
  { id: "desk", Icon: ShellDeskIcon },
  { id: "sessions", Icon: MessageSquareIcon },
  { id: "missions", Icon: ShellMissionIcon },
  { id: "memory", Icon: LayersIcon },
  { id: "evolution", Icon: ShellEvolutionIcon },
  { id: "settings", Icon: ShellSettingsIcon },
] as const;
export type Workspace = (typeof pages)[number]["id"];
export type Overlay = "commands" | "help" | "packs";

type Navigation = {
  onNavigate: (workspace: Workspace) => void;
  onOverlay: (overlay: Overlay) => void;
};

export function useShellShortcuts({ onNavigate, onOverlay }: Navigation) {
  useEffect(() => {
    function handle(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey) return;
      const target = event.target;
      if (target instanceof Element && (
        target.closest("input, textarea, select, [role='textbox'], [role='combobox'], [role='searchbox'], [role='dialog']") ||
        (target instanceof HTMLElement && target.isContentEditable)
      )) return;
      if (document.querySelector('dialog[open], [aria-modal="true"]')) return;
      if (event.ctrlKey || event.metaKey) {
        if (event.shiftKey) return;
        if (event.key.toLowerCase() === "k") {
          event.preventDefault();
          onOverlay("commands");
        } else if (/^[1-9]$/.test(event.key)) {
          const page = pages[Number(event.key) - 1];
          if (!page) return;
          event.preventDefault();
          onNavigate(page.id);
        }
      } else if (event.key === "?") {
        event.preventDefault();
        onOverlay("help");
      }
    }
    window.addEventListener("keydown", handle);
    return () => window.removeEventListener("keydown", handle);
  }, [onNavigate, onOverlay]);
}

export function WorkspaceBar({ workspace, onNavigate, onOverlay, children }: Navigation & {
  workspace: Workspace;
  children: ReactNode;
}) {
  function moveTab(event: ReactKeyEvent<HTMLButtonElement>, index: number) {
    const n = pages.length;
    const next = event.key === "ArrowRight" ? (index + 1) % n
      : event.key === "ArrowLeft" ? (index + n - 1) % n
      : event.key === "Home" ? 0 : event.key === "End" ? n - 1 : -1;
    const page = pages[next];
    if (!page) return;
    event.preventDefault();
    event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(`[data-ws="${page.id}"]`)?.focus();
    onNavigate(page.id);
  }
  return (
    <nav className="ct5-workspace-bar" aria-label={t.workspace}>
      <div className="ct5-workspace-tabs" role="tablist" aria-label={t.tabs}>
        {pages.map(({ id, Icon }, index) => (
          <button key={id} type="button" role="tab" data-ws={id} aria-selected={workspace === id}
            tabIndex={workspace === id ? 0 : -1}
            className={`ct5-workspace-tab${workspace === id ? " is-active" : ""}`}
            title={`${t.pages[id]} · ${fmt(t.wsShortcut, { n: index + 1 })}`}
            onClick={() => onNavigate(id)} onKeyDown={(event) => moveTab(event, index)}>
            <Icon />{t.pages[id]}
          </button>
        ))}
      </div>
      <div className="nc-tools">
        <button type="button" className="nc-tool nc-launch" aria-label={`${t.palette} · ${t.shortcut}`}
          title={`${t.palette} · ${t.shortcutHint}`} aria-haspopup="dialog" onClick={() => onOverlay("commands")}>
          <ShellSearchIcon /><span>{t.palette}</span><kbd>{t.shortcut}</kbd>
        </button>
        <button type="button" className="nc-tool" title={t.packCenter} aria-label={t.packCenter}
          aria-haspopup="dialog" onClick={() => onOverlay("packs")}>
          <ShellPackIcon /><span>{t.packs}</span>
        </button>
        {children}
      </div>
    </nav>
  );
}
