/**
 * 9.2：模型 / harness 分工规则引擎。
 *
 * 把“UI 归 Codex Astra、后端归 Gemini”这类分工从口头约定变成可编辑、可追溯的
 * 产品数据。支持按 task_kind 和 path_globs（复用 isolation/scope.ts 的 glob
 * 语义）匹配，规则改动立即对下一次 dispatch/recommend 与自动派单生效。
 */
import { randomUUID } from "node:crypto";
import {
  ERROR_CODES,
  dispatchRuleSchema,
  loc,
  type CreateDispatchRuleBody,
  type DispatchRule,
  type DispatchRuleMatch,
  type PatchDispatchRuleBody,
} from "@nexuscore/contracts";
import type { Store } from "../db.js";
import { HttpError } from "../errors.js";
import { scopeEntryCovers } from "../isolation/scope.js";

interface RuleRow {
  id: string;
  name: string;
  enabled: number;
  priority: number;
  task_kind: string | null;
  path_globs_json: string;
  target_harness_id: string | null;
  target_model: string | null;
  target_member_name: string | null;
  reason: string | null;
  created_at: string;
  updated_at: string;
}

function normalizePath(raw: string): string {
  let v = raw.trim().replaceAll("\\", "/");
  while (v.startsWith("./")) v = v.slice(2);
  if (v.length > 1) v = v.replace(/\/+$/, "");
  return v;
}

function rowToRule(row: RuleRow): DispatchRule {
  let globs: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.path_globs_json);
    if (Array.isArray(parsed)) globs = parsed.map((x) => String(x));
  } catch {
    globs = [];
  }
  return dispatchRuleSchema.parse({
    id: row.id,
    name: row.name,
    enabled: row.enabled === 1,
    priority: row.priority,
    task_kind: row.task_kind,
    path_globs: globs,
    target_harness_id: row.target_harness_id,
    target_model: row.target_model,
    target_member_name: row.target_member_name,
    reason: row.reason,
    created_at: row.created_at,
    updated_at: row.updated_at,
  });
}

/** 纯匹配函数：按 priority 降序选第一条命中的启用规则。 */
export function matchDispatchRule(
  rules: readonly DispatchRule[],
  input: { taskKind?: string | null; paths?: readonly string[] },
): DispatchRuleMatch | null {
  const taskKind = input.taskKind?.trim().toLowerCase() ?? null;
  const paths = (input.paths ?? []).map(normalizePath).filter((p) => p !== "");
  const sorted = [...rules]
    .filter((r) => r.enabled)
    .sort((a, b) => b.priority - a.priority || a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));

  for (const rule of sorted) {
    const matchedBy: Array<"task_kind" | "path_glob"> = [];
    const matchedPaths: string[] = [];

    if (rule.task_kind !== null) {
      const want = rule.task_kind.trim().toLowerCase();
      if (want === "*") {
        matchedBy.push("task_kind");
      } else if (taskKind !== null && taskKind === want) {
        matchedBy.push("task_kind");
      } else {
        continue;
      }
    }

    if (rule.path_globs.length > 0) {
      for (const rel of paths) {
        if (rule.path_globs.some((g) => scopeEntryCovers(normalizePath(g), rel))) {
          matchedPaths.push(rel);
        }
      }
      if (matchedPaths.length === 0) continue;
      matchedBy.push("path_glob");
    }

    if (matchedBy.length === 0) continue;
    return {
      rule_id: rule.id,
      rule_name: rule.name,
      priority: rule.priority,
      matched_by: matchedBy,
      matched_paths: matchedPaths,
      target_harness_id: rule.target_harness_id,
      target_model: rule.target_model,
      target_member_name: rule.target_member_name,
      reason: rule.reason,
    };
  }
  return null;
}

/** 判断某个派单候选是否符合命中的规则目标（规则里为 null 的维度不限制）。 */
export function candidateMatchesRule(
  candidate: { harness_id: string; model: string | null; name: string },
  match: DispatchRuleMatch,
): boolean {
  if (match.target_harness_id !== null && candidate.harness_id !== match.target_harness_id) return false;
  if (match.target_model !== null && candidate.model !== match.target_model) return false;
  if (
    match.target_member_name !== null &&
    candidate.name.toLowerCase() !== match.target_member_name.toLowerCase()
  ) {
    return false;
  }
  return true;
}

export class DispatchRulesService {
  private readonly store: Store;
  private readonly now: () => string;
  private readonly newId: () => string;

  constructor(store: Store, opts?: { now?: () => string; newId?: () => string }) {
    this.store = store;
    this.now = opts?.now ?? (() => new Date().toISOString());
    this.newId = opts?.newId ?? (() => randomUUID());
  }

  list(): DispatchRule[] {
    const rows = this.store.db
      .prepare("SELECT * FROM dispatch_routing_rules ORDER BY priority DESC, created_at ASC, id ASC")
      .all() as unknown as RuleRow[];
    return rows.map(rowToRule);
  }

  get(id: string): DispatchRule {
    const row = this.store.db
      .prepare("SELECT * FROM dispatch_routing_rules WHERE id = ?")
      .get(id) as unknown as RuleRow | undefined;
    if (!row) {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc(`分工规则不存在：${id}`, `Dispatch routing rule doesn't exist: ${id}`),
        loc("用 dispatch rules 查看现有规则 id", "Check existing rule ids with `dispatch rules`"),
      );
    }
    return rowToRule(row);
  }

  create(body: CreateDispatchRuleBody): DispatchRule {
    const id = this.newId();
    const ts = this.now();
    this.store.db
      .prepare(
        `INSERT INTO dispatch_routing_rules
           (id, name, enabled, priority, task_kind, path_globs_json,
            target_harness_id, target_model, target_member_name, reason, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        body.name,
        body.enabled ? 1 : 0,
        body.priority,
        body.task_kind ?? null,
        JSON.stringify(body.path_globs.map(normalizePath)),
        body.target_harness_id ?? null,
        body.target_model ?? null,
        body.target_member_name ?? null,
        body.reason ?? null,
        ts,
        ts,
      );
    return this.get(id);
  }

  patch(id: string, body: PatchDispatchRuleBody): DispatchRule {
    const prev = this.get(id);
    const nextTaskKind = body.task_kind !== undefined ? body.task_kind : prev.task_kind;
    const nextGlobs = body.path_globs !== undefined ? body.path_globs.map(normalizePath) : prev.path_globs;
    const nextHarness = body.target_harness_id !== undefined ? body.target_harness_id : prev.target_harness_id;
    const nextModel = body.target_model !== undefined ? body.target_model : prev.target_model;
    const nextMember = body.target_member_name !== undefined ? body.target_member_name : prev.target_member_name;

    if (!nextTaskKind && nextGlobs.length === 0) {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("规则至少要保留 task_kind 或 path_globs 之一", "A rule must keep at least one of task_kind or path_globs"),
        null,
      );
    }
    if (!nextHarness && !nextModel && !nextMember) {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("规则至少要保留一个路由目标（harness / model / member）", "A rule must keep at least one target (harness / model / member)"),
        null,
      );
    }

    const ts = this.now();
    this.store.db
      .prepare(
        `UPDATE dispatch_routing_rules
         SET name=?, enabled=?, priority=?, task_kind=?, path_globs_json=?,
             target_harness_id=?, target_model=?, target_member_name=?, reason=?, updated_at=?
         WHERE id=?`,
      )
      .run(
        body.name ?? prev.name,
        (body.enabled ?? prev.enabled) ? 1 : 0,
        body.priority ?? prev.priority,
        nextTaskKind,
        JSON.stringify(nextGlobs),
        nextHarness,
        nextModel,
        nextMember,
        body.reason !== undefined ? body.reason : prev.reason,
        ts,
        id,
      );
    return this.get(id);
  }

  delete(id: string): void {
    const res = this.store.db.prepare("DELETE FROM dispatch_routing_rules WHERE id = ?").run(id);
    if (Number(res.changes) === 0) {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc(`分工规则不存在：${id}`, `Dispatch routing rule doesn't exist: ${id}`),
        null,
      );
    }
  }

  match(input: { taskKind?: string | null; paths?: readonly string[] }): DispatchRuleMatch | null {
    return matchDispatchRule(this.list(), input);
  }
}
