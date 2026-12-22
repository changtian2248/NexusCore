import { sessionStatusLabel } from "../../lib/format.js";
import { ct } from "./strings.js";
import { useEffect, useState } from "react";
import type { SessionView } from "@nexuscore/contracts";
import { Card, PanelState, useLoad } from "../desk/ui.js";
import { deskApi } from "../desk/api.js";
import { Quota } from "./Quota.js";
export function useNarrow() {
  const [narrow, set] = useState(() => typeof window !== "undefined" && window.innerWidth <= 680);
  useEffect(() => {
    const update = () => set(window.innerWidth <= 680);
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  return narrow;
}
export function Mobile({ sessions, ready }: { sessions: SessionView[]; ready: boolean }) {
  const pending = useLoad(() => deskApi.approvals("pending"), [], 15000);
  return (
    <main className="app-shell nc-mobile" data-phase={ready ? "ready" : "offline"}>
      <h2>
        NexusCore{" "}
        <small>
          {ct.readOnly + " "}
          {ready ? ct.connected : ct.offline}
        </small>
      </h2>
      <Card title={ct.running + " " + sessions.filter((s) => s.status === "running").length}>
        <div className="nc-control">
          {sessions.map((s) => (
            <div className="nc-line" key={s.id}>
              <b>{s.title}</b>
              {sessionStatusLabel(s.status)}
            </div>
          ))}
        </div>
      </Card>
      <Card title={ct.awaitingApproval}>
        <PanelState load={pending}>
          <div className="nc-control">
            {pending.data?.length === 0 && ct.noPendingApprovals}
            {pending.data?.map((i) => (
              <article key={i.id}>
                <small>
                  {i.risk} · {i.kind}
                </small>
                {i.summary}
              </article>
            ))}
          </div>
        </PanelState>
      </Card>
      <Quota mobile />
    </main>
  );
}
