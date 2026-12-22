import { ct } from "./strings.js";
import { useState } from "react";
import { Card, PanelState } from "../desk/ui.js";
import { usePanel, read } from "./shared.js";
type Identity = {
  id: string;
  member_id: string;
  fingerprint: string;
  scopes: string[];
  revoked_at: string | null;
};
export function Identities({
  teamId,
  readOnly,
  members,
}: {
  teamId: string;
  readOnly: boolean;
  members: readonly { id: string; name: string }[];
}) {
  const { load, data, save, busy, error } = usePanel<{ identities: Identity[] }>(
    "teams/" + encodeURIComponent(teamId) + "/identity",
  );
  const [token, set] = useState("");
  return (
    <Card title={ct.teamIdentities}>
      <PanelState load={load}>
        <div className="nc-control">
          {members.map((m) => {
            const i = data?.identities.find((x) => x.member_id === m.id && !x.revoked_at);
            return (
              <article key={m.id}>
                <div className="nc-line">
                  <b>{m.name}</b>
                  <code>{i?.fingerprint ?? ct.noActiveFingerprint}</code>
                  {!readOnly && (
                    <button
                      disabled={busy || !!token}
                      onClick={() =>
                        confirm(ct.rotate + " " + m.name + " " + ct.rotateWarning) &&
                        void save("POST", { member_id: m.id }, "/rotate", (v) =>
                          set((v as { token: string }).token),
                        )
                      }
                    >
                      {ct.rotateIdentityToken}
                    </button>
                  )}
                </div>
                <small>{i?.scopes.join(" · ")}</small>
              </article>
            );
          })}
          {token && (
            <article>
              {ct.shownOnceStoreItSecurely}
              <code>{token}</code>
              <button onClick={() => set("")}>{ct.clear}</button>
            </article>
          )}
          {error}
        </div>
      </PanelState>
    </Card>
  );
}
export function Verify({ teamId, id }: { teamId: string; id: string }) {
  const [state, set] = useState(ct.verifyMessageIdentity);
  return (
    <button
      type="button"
      className="btn btn-secondary btn-sm"
      disabled={state === ct.verifying}
      onClick={async () => {
        set(ct.verifying);
        try {
          const r = await read<{ identity_source: string; verified: boolean; reason: string }>(
            "teams/" + encodeURIComponent(teamId) + "/messages/" + encodeURIComponent(id) + "/verify",
          );
          set(
            (r.identity_source ?? ct.unknownSource) +
              " · " +
              (r.verified ? ct.digestVerified : ct.notVerified + " " + r.reason),
          );
        } catch {
          set(ct.verificationUnavailableRetry);
        }
      }}
    >
      {state}
    </button>
  );
}
