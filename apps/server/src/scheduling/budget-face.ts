/**
 * B16 发送前预飞与预算可见面。账已经是真的（B2/B3），这包只读账本：
 * 预飞估构成、仪表板聚合、导出、浪费复盘。估算必须标「估」，事后
 * 拿实际 usage 对照——估算误差看得见，仪表板才值得信。
 */
import { randomUUID } from "node:crypto";
import { ERROR_CODES, loc } from "@nexuscore/contracts";
import type { Store } from "../db.js";
import { HttpError } from "../errors.js";
import { localized } from "../locale.js";
import { estimateTokens } from "../memory/content.js";
import { managedRulesText } from "./extensions.js";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * 图片在各家怎么计 token 没人给过我们统一口径（按分辨率、按块、按
 * 张的都有），探针只证明了图能到。所以每张按固定额度估并在响应里
 * 明说这是额度不是测量——总比当 0 算、估算系统性偏小强。
 */
export const IMAGE_ESTIMATE_TOKENS = 1600;

export class BudgetFaceService {
  constructor(
    private readonly store: Store,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  /**
   * 真实上下文占用端点（第七阶段遗留）：
   * 仅基于真实收据/turn usage 与实例模型目录的 context_tokens；
   * 查不到上限或没跑过轮次时诚实回 null / "unknown"，绝不编百分比。
   */
  sessionContext(
    sessionId: string,
    lookup?: {
      instanceId?: string | null;
      contextLimitTokens?: number | null;
      limitSource?: "model_catalog" | "unknown";
      compactionSupported?: boolean | null;
    },
  ): Record<string, unknown> {
    const session = this.store.getSession(sessionId);
    if (!session) {
      throw new HttpError(
        ERROR_CODES.SESSION_NOT_FOUND,
        loc("会话不存在", "That session doesn't exist"),
        loc("检查 id", "Check the id"),
      );
    }
    const turnStats = this.store.db
      .prepare("SELECT COUNT(*) AS n FROM turns WHERE session_id = ?")
      .get(sessionId) as { n: number };
    const eventStats = this.store.db
      .prepare("SELECT COUNT(*) AS n FROM events WHERE session_id = ?")
      .get(sessionId) as { n: number };
    const latestTurn = this.store.db
      .prepare(
        "SELECT id, ordinal, status, usage_json, started_at FROM turns WHERE session_id = ? ORDER BY ordinal DESC LIMIT 1",
      )
      .get(sessionId) as
      | { id: string; ordinal: number; status: string; usage_json: string | null; started_at: string }
      | undefined;
    const latestReceipt = this.store.db
      .prepare(
        `SELECT input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, reasoning_tokens, total_tokens, usage_source, total_source, created_at
           FROM usage_receipts
          WHERE session_id = ? AND outcome IN ('succeeded', 'cancelled', 'failed')
          ORDER BY created_at DESC LIMIT 1`,
      )
      .get(sessionId) as
      | {
          input_tokens: number | null;
          cache_read_tokens: number | null;
          cache_write_tokens: number | null;
          output_tokens: number | null;
          reasoning_tokens: number | null;
          total_tokens: number | null;
          usage_source: string;
          total_source: string;
          created_at: string;
        }
      | undefined;

    let parsedTurnUsage: Record<string, unknown> | null = null;
    if (latestTurn?.usage_json) {
      try {
        parsedTurnUsage = JSON.parse(latestTurn.usage_json) as Record<string, unknown>;
      } catch {
        parsedTurnUsage = null;
      }
    }
    const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
    const inputTokens = latestReceipt?.input_tokens ?? num(parsedTurnUsage?.["input_tokens"]);
    const cacheReadTokens = latestReceipt?.cache_read_tokens ?? num(parsedTurnUsage?.["cache_read_tokens"]);
    const cacheWriteTokens = latestReceipt?.cache_write_tokens ?? num(parsedTurnUsage?.["cache_write_tokens"]);
    const outputTokens = latestReceipt?.output_tokens ?? num(parsedTurnUsage?.["output_tokens"]);
    const reasoningTokens = latestReceipt?.reasoning_tokens ?? num(parsedTurnUsage?.["reasoning_tokens"]);
    const totalTokens = latestReceipt?.total_tokens ?? num(parsedTurnUsage?.["total_tokens"]);
    const promptTokens =
      inputTokens !== null || cacheReadTokens !== null || cacheWriteTokens !== null
        ? (inputTokens ?? 0) + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)
        : null;
    const usedTokens = promptTokens ?? totalTokens;
    const usageSource =
      latestReceipt?.usage_source ??
      (typeof parsedTurnUsage?.["source"] === "string" ? parsedTurnUsage["source"] : "unknown");

    const recentEvents = this.store.db
      .prepare("SELECT data_json FROM events WHERE session_id = ? ORDER BY seq DESC LIMIT 200")
      .all(sessionId) as unknown as Array<{ data_json: string }>;
    const estimatedHistoryTokens = recentEvents.reduce(
      (sum, row) => sum + estimateTokens(row.data_json, session.harness),
      0,
    );

    const limitTokens = lookup?.contextLimitTokens ?? null;
    const limitSource = limitTokens !== null ? (lookup?.limitSource ?? "model_catalog") : "unknown";
    const utilizationRatio =
      usedTokens !== null && limitTokens !== null && limitTokens > 0
        ? Math.min(10, Number((usedTokens / limitTokens).toFixed(4)))
        : null;

    return {
      session_id: sessionId,
      harness: session.harness,
      model: session.model,
      instance_id: lookup?.instanceId ?? null,
      context_limit_tokens: limitTokens,
      limit_source: limitSource,
      used_tokens: usedTokens,
      prompt_tokens: promptTokens,
      input_tokens: inputTokens,
      cache_read_tokens: cacheReadTokens,
      cache_write_tokens: cacheWriteTokens,
      output_tokens: outputTokens,
      reasoning_tokens: reasoningTokens,
      total_tokens: totalTokens,
      usage_source: usedTokens !== null ? usageSource : "unknown",
      utilization_ratio: utilizationRatio,
      estimated_history_tokens: estimatedHistoryTokens,
      estimated_history_source: "estimate",
      turn_count: Number(turnStats.n),
      event_count: Number(eventStats.n),
      latest_turn_id: latestTurn?.id ?? null,
      latest_turn_at: latestTurn?.started_at ?? null,
      compaction_supported: lookup?.compactionSupported ?? null,
    };
  }

  /**
   * 预飞：这一轮大概要喂进去多少，构成各占多少，池子还剩多少。
   * 历史按本会话事件文本估（原生续接时供应商那边还有自己的历史，
   * 我们看不见全貌——所以标估，并给上轮实际 input 做锚）。
   */
  preflight(sessionId: string, draft = "", opts: { reduce_memory?: boolean; threshold_tokens?: number; attachment_ids?: string[] } = {}): Record<string, unknown> {
    const session = this.store.getSession(sessionId);
    if (!session) throw new HttpError(ERROR_CODES.SESSION_NOT_FOUND, loc("会话不存在", "That session doesn't exist"), loc("检查 id", "Check the id"));
    const events = this.store.db.prepare(
      "SELECT type, data_json FROM events WHERE session_id=? ORDER BY seq DESC LIMIT 400",
    ).all(sessionId) as unknown as Array<{ type: string; data_json: string }>;
    let historyText = 0; let toolText = 0; let memoryText = 0; let teamText = 0;
    for (const e of events) {
      const n = estimateTokens(e.data_json, session.harness);
      if (e.type.startsWith("tool")) toolText += n;
      else if (e.type === "memory.injected") memoryText = Math.max(memoryText, n);
      else if (e.type.includes("team") || e.type.includes("message.received")) teamText += n;
      else if (e.type.includes("message") || e.type.includes("turn")) historyText += n;
    }
    const rules = estimateTokens(managedRulesText(this.store, session.workspace_path), session.harness);
    const draftTokens = estimateTokens(draft, session.harness);
    const memory = opts.reduce_memory ? Math.floor(memoryText * 0.3) : memoryText;
    const last = this.store.db.prepare(
      "SELECT input_tokens, cache_read_tokens, total_tokens, created_at FROM usage_receipts WHERE session_id=? AND input_tokens IS NOT NULL ORDER BY created_at DESC LIMIT 1",
    ).get(sessionId) as Record<string, unknown> | undefined;
    // 第七阶段接缝：附件是真要喂进去的。文本附件发送时整份内联，
    // 按本体估；图片按上面的固定额度。给错会话的 id 当场拒，和发送
    // 路径同一口径，别估出一份发不出去的账。
    const attachmentDetails: Record<string, unknown>[] = [];
    let attachmentTokens = 0;
    for (const aid of opts.attachment_ids ?? []) {
      const row = this.store.db.prepare("SELECT * FROM attachments WHERE id=? AND session_id=?").get(aid, sessionId) as
        { id: string; name: string; kind: string; size_bytes: number; stored_rel: string } | undefined;
      if (!row) throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("附件不存在，或者不是这个会话的", "That attachment doesn't exist, or it belongs to another session"), null, { attachment_id: aid });
      let tokens: number; let basis: string;
      if (row.kind === "text") {
        const full = join(this.store.dataDir, row.stored_rel);
        tokens = existsSync(full) ? estimateTokens(readFileSync(full, "utf8"), session.harness) : 0;
        basis = existsSync(full) ? "inline_text_body" : "body_missing";
      } else { tokens = IMAGE_ESTIMATE_TOKENS; basis = "fixed_image_allowance"; }
      attachmentTokens += tokens;
      attachmentDetails.push({ id: row.id, name: row.name, kind: row.kind, size_bytes: row.size_bytes, estimated_tokens: tokens, basis });
    }
    const components = {
      history_estimate: historyText, tool_results_estimate: toolText,
      memory_index_estimate: memory, team_messages_estimate: teamText,
      rules_estimate: rules, draft_estimate: draftTokens,
      attachments_estimate: attachmentTokens,
    };
    const total = Object.values(components).reduce((a, b) => a + b, 0);
    const threshold = opts.threshold_tokens ?? 120_000;
    // 池子余量：全局池 + 这个会话归属的使命池（resource_pools 表只有 scope 与 mission_id，无 team_id 列）。
    const missionId = session.mission_id ?? null;
    const pools = this.store.db
      .prepare(
        `SELECT * FROM resource_pools
         WHERE metric='tokens' AND (
           scope = 'global'
           OR (scope = 'mission' AND mission_id IS NOT NULL AND mission_id = ?)
         )`,
      )
      .all(missionId) as unknown as Array<Record<string, unknown>>;
    const poolViews = pools.map((p) => {
      const used = this.store.db.prepare(
        `SELECT COALESCE(SUM(CASE WHEN r.status='settled' OR r.settled_at IS NOT NULL THEN COALESCE(r.total_tokens, r.settled_tokens,0) ELSE 0 END),0) AS used,
                COALESCE(SUM(CASE WHEN r.status='reserved' AND r.settled_at IS NULL THEN r.reserved_tokens ELSE 0 END),0) AS reserved
         FROM usage_receipt_pools rp JOIN usage_receipts r ON r.id=rp.receipt_id
         WHERE rp.pool_id=? AND r.status NOT IN ('denied','released')`,
      ).get(String(p["id"])) as Record<string, unknown>;
      const hard = p["hard_limit"] === null ? null : Number(p["hard_limit"]);
      return { id: p["id"], scope: p["scope"], name: p["name"], hard_limit: hard,
        used: Number(used["used"]), reserved: Number(used["reserved"]),
        remaining: hard === null ? null : Math.max(0, hard - Number(used["used"]) - Number(used["reserved"])),
        period: p["period"], reset_at: p["reset_at"] ?? null };
    });
    const id = randomUUID();
    this.store.db.prepare("INSERT INTO preflight_estimates (id, session_id, estimated_input_tokens, detail_json, created_at) VALUES (?,?,?,?,?)")
      .run(id, sessionId, total, JSON.stringify(components), this.now());
    return {
      estimate_id: id, is_estimate: true,
      note: localized(loc("这是估算：原生续接的历史在供应商那边，我们看不见全貌。上轮实际 input 在下面做锚，发送后可以对照误差。", "This is an estimate: with native resume, part of the history lives with the provider. The last turn's actual input is below as an anchor, and you can compare the error after sending.")),
      components, estimated_input_tokens: total,
      attachments: attachmentDetails,
      ...(attachmentDetails.some((a) => a["basis"] === "fixed_image_allowance")
        ? { attachment_note: localized(loc(`图片每张按 ${IMAGE_ESTIMATE_TOKENS} token 的固定额度估：各家计费口径不一样，这是额度不是测量`, `Each image counts as a fixed ${IMAGE_ESTIMATE_TOKENS}-token allowance: providers meter images differently, so this is an allowance, not a measurement`)) }
        : {}),
      last_actual: last ? { input_tokens: last["input_tokens"], cache_read_tokens: last["cache_read_tokens"],
        cache_hit_rate: last["input_tokens"] ? Number(last["cache_read_tokens"] ?? 0) / Number(last["input_tokens"]) : null, at: last["created_at"] } : null,
      pools: poolViews,
      over_threshold: total > threshold, threshold_tokens: threshold,
      options: total > threshold ? [
        { id: "reduce_memory", label: localized(loc("减记忆索引再估", "Reduce the memory index and re-estimate")) },
        { id: "new_session", label: localized(loc("开新会话带交接（压缩）", "Start a fresh session with a handoff (compaction)")) },
        { id: "cheaper_instance", label: localized(loc("换便宜的实例", "Switch to a cheaper instance")) },
        { id: "send_anyway", label: localized(loc("照发", "Send anyway")) },
      ] : [{ id: "send_anyway", label: localized(loc("照发", "Send")) }],
    };
  }

  /** 估算 vs 实际：最近的预飞和它之后第一张收据对照。 */
  preflightAccuracy(sessionId: string): Record<string, unknown> {
    const rows = this.store.db.prepare(
      "SELECT * FROM preflight_estimates WHERE session_id=? ORDER BY created_at DESC LIMIT 10",
    ).all(sessionId) as unknown as Array<Record<string, unknown>>;
    return { items: rows.map((r) => {
      const actual = this.store.db.prepare(
        "SELECT input_tokens, total_tokens, created_at FROM usage_receipts WHERE session_id=? AND created_at>=? AND input_tokens IS NOT NULL ORDER BY created_at LIMIT 1",
      ).get(sessionId, String(r["created_at"])) as Record<string, unknown> | undefined;
      return { estimate_id: r["id"], estimated: r["estimated_input_tokens"], at: r["created_at"],
        actual_input: actual?.["input_tokens"] ?? null,
        error_ratio: actual?.["input_tokens"] ? Number(r["estimated_input_tokens"]) / Number(actual["input_tokens"]) : null };
    }) };
  }

  dashboard(days = 30): Record<string, unknown> {
    const since = new Date(Date.parse(this.now()) - days * 86_400_000).toISOString();
    const agg = (col: string) => this.store.db.prepare(
      `SELECT COALESCE(${col},'') AS key, COUNT(*) AS calls,
        COALESCE(SUM(COALESCE(total_tokens, settled_tokens,0)),0) AS tokens,
        COALESCE(SUM(output_tokens),0) AS output_tokens,
        COALESCE(SUM(input_tokens),0) AS input_tokens,
        COALESCE(SUM(cache_read_tokens),0) AS cache_read_tokens,
        CASE WHEN SUM(input_tokens)>0 THEN CAST(SUM(cache_read_tokens) AS REAL)/SUM(input_tokens) ELSE NULL END AS cache_hit_rate
       FROM usage_receipts WHERE created_at>=? AND status NOT IN ('denied','released')
       GROUP BY key ORDER BY tokens DESC`,
    ).all(since);
    const byDay = this.store.db.prepare(
      `SELECT substr(created_at,1,10) AS day, COUNT(*) AS calls,
        COALESCE(SUM(COALESCE(total_tokens, settled_tokens,0)),0) AS tokens
       FROM usage_receipts WHERE created_at>=? AND status NOT IN ('denied','released')
       GROUP BY day ORDER BY day`,
    ).all(since);
    const total = this.store.db.prepare(
      `SELECT COUNT(*) AS calls, COALESCE(SUM(COALESCE(total_tokens, settled_tokens,0)),0) AS tokens,
        COALESCE(SUM(output_tokens),0) AS output_tokens FROM usage_receipts
       WHERE created_at>=? AND status NOT IN ('denied','released')`,
    ).get(since) as Record<string, unknown>;
    const lastHour = this.store.db.prepare(
      `SELECT COALESCE(SUM(COALESCE(total_tokens, settled_tokens,0)),0) AS tokens FROM usage_receipts
       WHERE created_at>=? AND status NOT IN ('denied','released')`,
    ).get(new Date(Date.parse(this.now()) - 3_600_000).toISOString()) as Record<string, unknown>;
    return {
      since, days, total: { calls: Number(total["calls"]), tokens: Number(total["tokens"]), output_tokens: Number(total["output_tokens"]) },
      burn_rate_tokens_per_hour: Number(lastHour["tokens"]),
      by_day: byDay, by_harness: agg("harness"), by_provider: agg("provider_id"),
      by_model: agg("COALESCE(model_actual, model_requested)"), by_entry: agg("entry"),
      by_mission: agg("mission_id"), by_team: agg("team_id"),
      // B16-1：同模型不同 Harness，口径不同（缓存/推理记法）时明说。
      comparability_note: localized(loc("跨执行器比同一个模型要小心：缓存读、推理 token 的记法各家不一样，total 的口径在收据的 total_source 里。口径不同的数字摆在一起只是参考，不是排名。", "Compare the same model across executors with care: cache reads and reasoning tokens are counted differently, and each receipt records its total_source. Numbers with different bases sit side by side as reference, not as a ranking.")),
    };
  }

  exportLedger(format: "csv" | "json", days = 30): { content_type: string; body: string; rows: number; total_tokens: number } {
    const since = new Date(Date.parse(this.now()) - days * 86_400_000).toISOString();
    const rows = this.store.db.prepare(
      `SELECT id, created_at, entry, status, harness, provider_id, instance_id, model_requested, model_actual,
        session_id, team_id, mission_id, task_id, input_tokens, cache_read_tokens, output_tokens,
        total_tokens, settled_tokens, reserved_tokens, total_source, outcome
       FROM usage_receipts WHERE created_at>=? ORDER BY created_at`,
    ).all(since) as unknown as Array<Record<string, unknown>>;
    const total = rows.filter((r) => !["denied", "released"].includes(String(r["status"])))
      .reduce((a, r) => a + Number(r["total_tokens"] ?? r["settled_tokens"] ?? 0), 0);
    if (format === "json") return { content_type: "application/json", body: JSON.stringify({ since, total_tokens: total, receipts: rows }, null, 2), rows: rows.length, total_tokens: total };
    const cols = rows.length ? Object.keys(rows[0]!) : ["id"];
    const esc = (v: unknown) => {
      if (v === null || v === undefined) return "";
      let s = String(v);
      if (typeof v === "string" && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
      return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
    };
    return { content_type: "text/csv", body: [cols.join(","), ...rows.map((r) => cols.map((c) => esc(r[c])).join(","))].join("\n"), rows: rows.length, total_tokens: total };
  }

  /** 浪费复盘：数字出收据和样本，模型只该写解读——这里连解读都不编。 */
  wasteReview(days = 7): Record<string, unknown> {
    const since = new Date(Date.parse(this.now()) - days * 86_400_000).toISOString();
    const retries = this.store.db.prepare(
      `SELECT a.task_id, t.title, COUNT(*) AS attempts, COALESCE(SUM(s.tokens),0) AS tokens
       FROM profile_samples s JOIN team_attempts a ON a.id=s.attempt_id JOIN team_tasks t ON t.id=a.task_id
       WHERE s.recorded_at>=? GROUP BY a.task_id HAVING attempts>1 ORDER BY tokens DESC LIMIT 10`,
    ).all(since);
    const rework = this.store.db.prepare(
      `SELECT combo_key, COUNT(*) AS gated, SUM(CASE WHEN acceptance_verdict<>'passed' THEN 1 ELSE 0 END) AS failed,
        COALESCE(SUM(tokens),0) AS tokens FROM profile_samples
       WHERE acceptance_verdict IS NOT NULL AND recorded_at>=? GROUP BY combo_key ORDER BY failed DESC LIMIT 10`,
    ).all(since);
    const cachePoor = this.store.db.prepare(
      `SELECT harness, COALESCE(model_actual, model_requested) AS model, COUNT(*) AS calls,
        SUM(input_tokens) AS input, SUM(cache_read_tokens) AS cache_read,
        CASE WHEN SUM(input_tokens)>0 THEN CAST(SUM(cache_read_tokens) AS REAL)/SUM(input_tokens) ELSE NULL END AS hit_rate
       FROM usage_receipts WHERE created_at>=? AND input_tokens>10000
       GROUP BY harness, model HAVING calls>=3 ORDER BY hit_rate ASC LIMIT 10`,
    ).all(since);
    const bigCalls = this.store.db.prepare(
      `SELECT id, entry, harness, session_id, task_id, total_tokens, input_tokens, output_tokens, created_at
       FROM usage_receipts WHERE created_at>=? AND total_tokens IS NOT NULL ORDER BY total_tokens DESC LIMIT 10`,
    ).all(since);
    const failedSpend = this.store.db.prepare(
      `SELECT COUNT(*) AS calls, COALESCE(SUM(COALESCE(total_tokens, settled_tokens,0)),0) AS tokens
       FROM usage_receipts WHERE created_at>=? AND outcome IN ('failed','error','cancelled')`,
    ).get(since);
    const findings: Array<Record<string, unknown>> = [];
    if ((retries as unknown[]).length) findings.push({ kind: "retries", items: retries });
    if ((rework as Array<Record<string,unknown>>).some((r) => Number(r["failed"]) > 0)) findings.push({ kind: "rework", items: rework });
    if ((cachePoor as unknown[]).length) findings.push({ kind: "cache", items: cachePoor });
    return { since, days, top_findings: findings.slice(0, 3), biggest_calls: bigCalls, failed_spend: failedSpend,
      note: localized(loc("数字全出收据和不可变样本，可下钻到 task_id 和收据 id。没数据就是没数据，不编浪费。", "Every number comes from receipts and immutable samples, and drills down to a task or receipt id. No data means no invented waste.")) };
  }
}
