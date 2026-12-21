import type { HarnessDescriptor, SessionView, Team } from "@nexuscore/contracts";
export type DeskTab = "overview" | "inbox" | "running" | "wakes" | "budget" | "extensions" | "dispatch" | "audit";
export interface DeskContext {
  sessions: readonly SessionView[];
  teams: readonly Team[];
  harnesses: readonly HarnessDescriptor[];
  harnessesError: string | null;
  go: (tab: DeskTab) => void;
  openSession: (id: string) => void;
  openTeam: (id: string) => void;
  openMission: (id: string) => void;
  newSession: () => void;
  openSettings: () => void;
  toast: (kind: "error" | "success" | "info", message: string) => void;
}
