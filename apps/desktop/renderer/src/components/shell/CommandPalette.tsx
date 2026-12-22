import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import type { Mission, SessionView, Team } from "@nexuscore/contracts";
import { ct5Api } from "../../features/ct5/api.js";
import { missionStatusLabel } from "../../features/ct5/logic.js";
import { lazy, fmt, copy  } from "../../i18n/index.js";
import { teamStatusLabel } from "../../lib/teamFormat.js";
import {
  ChevronRightIcon, MessageSquareIcon, PlusIcon, ServerIcon, ShellMissionIcon,
  ShellPackIcon, ShellSearchIcon, ShellSettingsIcon, ShellTeamIcon, SunIcon,
} from "../Icons.js";
import { pages, type Workspace } from "./WorkspaceBar.js";

const t = lazy(() => copy.shell); // 模块级抄会冻住语言
interface Command {
  key: string;
  label: string;
  Icon: typeof MessageSquareIcon;
  hint?: string;
  run: () => void;
}

interface CommandsProps {
  sessions: readonly SessionView[];
  teams: readonly Team[];
  onNavigate: (page: Workspace) => void;
  onSession: (id: string) => void;
  onTeam: (id: string) => void;
  onMission: (id: string) => void;
  onNewSession: () => void;
  onNewTeam: () => void;
  onNewMission: () => void;
  onTheme: (() => void) | undefined;
  onPacks: () => void;
  onManager: () => void;
  onClose: () => void;
}

export function CommandPalette(props: CommandsProps) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [missions, setMissions] = useState<readonly Mission[] | null>(null);
  const [failed, setFailed] = useState(false);
  const listId = useId();
  const activeRow = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let disposed = false;
    void ct5Api.listMissions().then(
      (items) => { if (!disposed) setMissions(items); },
      () => { if (!disposed) setFailed(true); },
    );
    return () => { disposed = true; };
  }, []);

  const groups: { name: string; commands: Command[] }[] = [
    { name: t.workspace, commands: pages.map(({ id, Icon }, index) => ({
      key: id, Icon, label: t.pages[id], hint: fmt(t.wsShortcut, { n: index + 1 }),
      run: () => props.onNavigate(id),
    })) },
    { name: t.actions, commands: [
      { key: "new-session", Icon: PlusIcon, label: copy.sidebar.newSession, run: props.onNewSession },
      { key: "new-team", Icon: ShellTeamIcon, label: copy.team.sidebar.newTeam, run: props.onNewTeam },
      { key: "new-mission", Icon: ShellMissionIcon, label: t.newMission, run: props.onNewMission },
      ...(props.onTheme ? [{ key: "theme", Icon: SunIcon, label: t.cycleTheme, run: props.onTheme }] : []),
      { key: "preferences", Icon: ShellSettingsIcon, label: t.openSettings, run: () => props.onNavigate("settings") },
      { key: "packs", Icon: ShellPackIcon, label: t.openPacks, run: props.onPacks },
      { key: "manager", Icon: ServerIcon, label: t.openManager, run: props.onManager },
    ] },
    { name: t.pages.sessions, commands: props.sessions.map((session) => ({
      key: `session:${session.id}`, Icon: MessageSquareIcon, label: session.title || copy.header.untitled,
      hint: [session.harness, session.model].filter(Boolean).join(" · "), run: () => props.onSession(session.id),
    })) },
    { name: copy.team.sidebar.title, commands: props.teams.map((team) => ({
      key: `team:${team.id}`, Icon: ShellTeamIcon, label: team.name,
      hint: teamStatusLabel(team.status), run: () => props.onTeam(team.id),
    })) },
    { name: t.pages.missions, commands: (missions ?? []).map((mission) => ({
      key: `mission:${mission.id}`, Icon: ShellMissionIcon, label: mission.title,
      hint: missionStatusLabel(mission.status), run: () => props.onMission(mission.id),
    })) },
  ];
  const terms = query.trim().toLowerCase().split(/\s+/);
  const items: Command[] = [];
  const matches = groups.map(({ name, commands }) => ({
    name,
    rows: commands.flatMap((cmd) => {
      const text = `${cmd.label} ${cmd.hint ?? ""} ${cmd.key}`.toLowerCase();
      return terms.every((term) => text.includes(term)) ? [{ cmd, index: items.push(cmd) - 1 }] : [];
    }),
  }));
  const active = Math.max(0, items.findIndex((item) => item.key === selected));
  const current = items[active];
  useEffect(() => {
    activeRow.current?.scrollIntoView({ block: "nearest" });
  }, [active, current?.key, query]);

  function execute(cmd: Command) {
    props.onClose();
    cmd.run();
  }
  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || !current) return;
    if (event.key === "Enter") {
      event.preventDefault();
      execute(current);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setSelected(items[(active + step + items.length) % items.length]?.key ?? null);
    }
  }

  return (
    <>
      <div className="nc-command-input">
        <ShellSearchIcon size={20} />
        <input data-initial-focus="" role="combobox" aria-label={t.search} aria-expanded="true"
          aria-controls={listId} aria-autocomplete="list" autoComplete="off" spellCheck={false}
          aria-activedescendant={current ? `${listId}-${active}` : undefined}
          value={query} placeholder={t.search} onKeyDown={onKeyDown}
          onChange={(event) => { setQuery(event.target.value); setSelected(null); }} />
        <button type="button" title={t.close} aria-label={t.close} onClick={props.onClose}><kbd>{t.escape}</kbd></button>
      </div>
      <div id={listId} role="listbox" className="nc-results" aria-label={t.results}>
        {matches.map(({ name, rows }) => rows.length > 0 && (
          <div role="group" aria-label={name} key={name}>
            <div className="nc-group-title" aria-hidden="true">{name}</div>
            {rows.map(({ cmd, index }) => (
              <div key={cmd.key} role="option" id={`${listId}-${index}`} aria-selected={active === index}
                ref={active === index ? activeRow : null} title={cmd.label}
                onMouseDown={(event) => event.preventDefault()} onClick={() => execute(cmd)}
                onMouseMove={() => { if (active !== index) setSelected(cmd.key); }}>
                <cmd.Icon /><span className="nc-clip">{cmd.label}</span>
                {cmd.hint && <small className="nc-clip">{cmd.hint}</small>}<ChevronRightIcon size={14} />
              </div>
            ))}
          </div>
        ))}
      </div>
      {(missions === null || !current) && (
        <p className="nc-command-note" role="status">
          {!current && missions !== null ? t.noResults : failed ? t.missionUnavailable : missions === null ? t.missionLoading : t.noResults}
        </p>
      )}
      <footer className="nc-command-footer">
        <kbd>{t.arrows}</kbd>{t.choose}<kbd>{t.enter}</kbd>{t.confirm}<kbd>{t.escape}</kbd>{t.close}
      </footer>
    </>
  );
}
