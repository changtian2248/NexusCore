import { ct } from "./strings.js";
import { useState } from "react";
import { Card, PanelState } from "../desk/ui.js";
import { usePanel } from "./shared.js";
type Rule = {
  id: string;
  name: string;
  enabled: boolean;
  priority: number;
  task_kind: string | null;
  path_globs: string[];
  target_harness_id: string | null;
  target_model: string | null;
  target_member_name: string | null;
  reason: string | null;
};
type Match = { rule_name: string; matched_paths: string[]; reason: string | null } & Pick<
  Rule,
  "target_harness_id" | "target_member_name" | "target_model"
>;
function target(r: Rule | Match) {
  return [r.target_harness_id, r.target_model, r.target_member_name].filter(Boolean).join(" · ");
}
export function Hit({ decision }: { decision: unknown }) {
  const m = (decision as { matched_rule?: Match | null }).matched_rule;
  return m === undefined ? null : (
    <p role="status">
      {m ? (
        <>
          <b>
            {ct.matched + " "}
            {m.rule_name}
          </b>{" "}
          → {target(m)} {m.matched_paths.join(", ")} {m.reason}
        </>
      ) : (
        ct.noMatchingRule
      )}
    </p>
  );
}
const split = (v: FormDataEntryValue | undefined) =>
  String(v ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
export function Rules() {
  const { load, data, save, busy, error } = usePanel<{ rules: Rule[] }>("dispatch/rules");
  const [edit, select] = useState<Rule | null | undefined>(),
    [result, show] = useState<unknown>();
  return (
    <Card title={ct.dispatchRules} sub={ct.chooseExecutorModelAndMember}>
      <PanelState load={load}>
        <div className="nc-control">
          {data?.rules.map((r) => (
            <article key={r.id}>
              <div className="nc-line">
                <b>
                  {r.name} · {r.enabled ? ct.enabled : ct.disabled}
                </b>
                <small>
                  {ct.priority + " "}
                  {r.priority}
                </small>
                <button disabled={busy} onClick={() => select(r)}>
                  {ct.edit}
                </button>
                <button
                  disabled={busy}
                  onClick={() =>
                    confirm(ct.deleteRule + r.name + ct.endQuestion) &&
                    void save("DELETE", undefined, "/" + encodeURIComponent(r.id), () => {
                      select(undefined);
                      show(undefined);
                    })
                  }
                >
                  {ct.delete}
                </button>
              </div>
              {[r.task_kind, ...r.path_globs].filter(Boolean).join(" · ")} → {target(r)}
            </article>
          ))}
          {!data?.rules.length && <p>{ct.noRules}</p>}
          {edit === undefined ? (
            <button onClick={() => select(null)}>{ct.newRule}</button>
          ) : (
            <form
              key={edit?.id ?? "new"}
              onSubmit={(e) => {
                e.preventDefault();
                const f = Object.fromEntries(new FormData(e.currentTarget));
                void save(
                  edit ? "PATCH" : "POST",
                  {
                    ...Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v || null])),
                    enabled: !!f.enabled,
                    priority: Number(f.priority),
                    path_globs: split(f.path_globs),
                  },
                  edit ? "/" + encodeURIComponent(edit.id) : "",
                  () => {
                    select(undefined);
                    show(undefined);
                  },
                );
              }}
            >
              <label>
                {ct.name + " "}
                <input required name="name" defaultValue={edit?.name} />
              </label>
              <label>
                {ct.priority + " "}
                <input type="number" required name="priority" defaultValue={edit?.priority ?? 100} />
              </label>
              <label>
                {ct.taskType + " "}
                <input name="task_kind" defaultValue={edit?.task_kind ?? ""} />
              </label>
              <label>
                {ct.pathGlobsCommaSeparated + " "}
                <input name="path_globs" defaultValue={edit?.path_globs.join(", ")} />
              </label>
              <label>
                {ct.executor + " "}
                <input name="target_harness_id" defaultValue={edit?.target_harness_id ?? ""} />
              </label>
              <label>
                {ct.model + " "}
                <input name="target_model" defaultValue={edit?.target_model ?? ""} />
              </label>
              <label>
                {ct.member + " "}
                <input name="target_member_name" defaultValue={edit?.target_member_name ?? ""} />
              </label>
              <label>
                {ct.reason + " "}
                <input name="reason" defaultValue={edit?.reason ?? ""} />
              </label>
              <label>
                <input type="checkbox" name="enabled" defaultChecked={edit?.enabled ?? true} />{" "}
                {" " + ct.enabled + " "}
              </label>
              <button disabled={busy}>{ct.saveRule}</button>
              <button type="button" onClick={() => select(undefined)}>
                {ct.cancel}
              </button>
            </form>
          )}
          <form
            onChange={() => show(undefined)}
            onSubmit={(e) => {
              e.preventDefault();
              const f = Object.fromEntries(new FormData(e.currentTarget));
              show(undefined);
              void save(
                "POST",
                { task_kind: f.task_kind || null, paths: split(f.paths) },
                "/match",
                show,
                false,
              );
            }}
          >
            <label>
              {ct.taskType + " "}
              <input name="task_kind" placeholder="review" />
            </label>
            <label>
              {ct.filePathsCommaSeparated + " "}
              <input name="paths" placeholder="src/main.ts" />
            </label>
            <button disabled={busy}>{ct.testMatch}</button>
          </form>
          {result != null && <Hit decision={result} />}
          {error}
        </div>
      </PanelState>
    </Card>
  );
}
