/**
 * 第七阶段界面线组件测试。呈现层直渲（node + SSR，和 workspaces.test 同路子），
 * 钉的主要是状态诚实：未验证不绿、高风险不进批量、断线和空长得不一样、
 * 清单型扩展不明说成已加载、面板抛错其余活着、紧急停止全仓只有一个开关。
 * 数据是夹具，只证明接线和呈现，不证明服务端。
 */
import { readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ApprovalItem, HarnessDescriptor, SessionView } from "@nexuscore/contracts";
import { ErrorBoundary } from "../../components/ErrorBoundary.js";
import { MessageList, TIMELINE_WINDOW } from "../../components/MessageList.js";
import type { SessionEventState, TurnState } from "../../lib/eventStore.js";
import type { BudgetDashboard, DiagnosticsSnapshot, Digest, ExtensionList, Preflight, WakeRow, WasteReview } from "./api.js";
import { deskRequest } from "./api.js";
import { BudgetView } from "./Budget.js";
import type { DeskContext } from "./context.js";
import { EmergencyStopView } from "./EmergencyStopControl.js";
import { ExtensionsView } from "./Extensions.js";
import { ApprovalCard } from "./Inbox.js";
import { DiagnosticsView, WakeRowView } from "./Ops.js";
import { HealthList, OverviewView } from "./Overview.js";
import { PreflightView } from "./Preflight.js";
import { deskText } from "./strings.js";
import { PanelState } from "./ui.js";

const ctx: DeskContext = {
  sessions: [], teams: [], harnesses: [], harnessesError: null,
  go: () => undefined, openSession: () => undefined, openTeam: () => undefined,
  openMission: () => undefined, newSession: () => undefined,
  openSettings: () => undefined, toast: () => undefined,
};
const harness = (over: Record<string, unknown>): HarnessDescriptor => ({
  id: "codex", name: "Codex", description: "", installed: true, version: "1",
  auth_state: "logged_in", availability: "unverified", unavailable_reason: null,
  capabilities: {}, models: [], kind: "real", install_state: "configured",
  verification: { level: "unverified", verified_at: null, harness_version: null, evidence: null },
  runnable: true, run_warning: "还没真跑通过", recommended: false, ...over,
} as unknown as HarnessDescriptor);

describe("状态诚实", () => {
  it("未验证是空心点，跑不了是红点带原因，只有真验证过才绿", () => {
    const html = renderToStaticMarkup(<HealthList breakers={[]} harnesses={[
      harness({}),
      harness({ id: "agy", name: "Antigravity", runnable: false, install_state: "blocked",
        unavailable_reason: "没 Google 账号" }),
      harness({ id: "cc", name: "Claude Code", availability: "ready", run_warning: null,
        verification: { level: "e2e_verified", verified_at: "2026-12-20", harness_version: "2", evidence: "x" } }),
    ]} />);
    expect(html.match(/desk-dot is-ok/g)).toHaveLength(1);
    expect(html).toContain("desk-dot is-unverified");
    expect(html).toContain("desk-dot is-bad");
    expect(html).toContain("没 Google 账号");
  });

  it("断路器开着就摆在同一行，带原因", () => {
    const html = renderToStaticMarkup(<HealthList harnesses={[harness({})]} breakers={[{
      key: "codex", harness: "codex", instance_id: null, provider_id: null, state: "open",
      consecutive_failures: 5, last_class: "rate_limit", reason: "上游 429",
      opened_at: null, recover_at: "2026-12-21T12:00:00Z", updated_at: "",
    }]} />);
    expect(html).toContain("上游 429");
    expect(html).toContain(deskText.dispatch.breakerStates["open"]);
  });

  it("空和断线长得不一样", () => {
    const empty = renderToStaticMarkup(
      <PanelState load={{ data: [], error: null, loading: false, reload: async () => undefined }}>
        <p>空状态文案</p></PanelState>);
    const broken = renderToStaticMarkup(
      <PanelState load={{ data: null, error: "连不上服务端", loading: false, reload: async () => undefined }}>
        <p>空状态文案</p></PanelState>);
    expect(empty).toContain("空状态文案");
    expect(broken).not.toContain("空状态文案");
    expect(broken).toContain("连不上服务端");
    expect(broken).toContain('role="alert"');
  });

  it("刷新失败保留旧数据并明说错误，不装空", () => {
    const html = renderToStaticMarkup(
      <PanelState load={{ data: [1], error: "超时", loading: false, reload: async () => undefined }}>
        <p>旧数据</p></PanelState>);
    expect(html).toContain("旧数据");
    expect(html).toContain("超时");
  });

  it("请求层把网络错误和错误信封都变成抛错，不返回空", async () => {
    await expect(deskRequest("/x", {}, async () => { throw new Error("down"); })).rejects.toThrow();
    await expect(deskRequest("/x", {}, async () => new Response(
      JSON.stringify({ error: { code: "E", message: "服务端原话" } }), { status: 409 })))
      .rejects.toThrow("服务端原话");
  });
});

describe("总览", () => {
  it("冷启动四问都在，关窗警告用服务端原文", () => {
    const digest: Digest = {
      since: "", generated_at: "", quiet_hours_now: false,
      spend: { tokens: 123456, output_tokens: 4000, calls: 9, by_entry: [{ entry: "mission", calls: 9, tokens: 123456 }] },
      pending_approvals: [{ id: "a", kind: "budget_increase", summary: "要额度", risk: "high", mission_id: null, expires_at: "" }],
      pending_count: 3, cycles: [{ status: "done", n: 2 }], empty_cycles: 1,
      tasks: [{ status: "blocked", n: 1 }],
      stuck_tasks: [{ id: "t", title: "卡住的活", status: "blocked", status_reason: "等上游" }],
      missions: [], wakes: { active: 2, missed_total: 1 }, running_now: 1, emergency_stop: false,
    };
    const html = renderToStaticMarkup(<OverviewView ctx={{ ...ctx, harnesses: [harness({})] }}
      digest={digest} breakers={[]}
      running={{ generated_at: "", emergency_stop: {} as never, items: [{
        kind: "turn", id: "1", label: "在跑的轮次", session_id: "s", harness: "codex",
        instance_id: null, tokens_reserved: 5000, tokens_settled: null,
        started_at: null, elapsed_ms: 65_000, status: "running" }] }}
      presence={{ background_service: false, tray: false, autostart: false, active_missions: 1,
        active_wakes: 2, next_wake_at: "2026-12-21T18:00:00Z", warning: "服务端给的关窗原文" }} />);
    expect(html).toContain("服务端给的关窗原文");
    expect(html).toContain("在跑的轮次");
    expect(html).toContain("卡住的活");
    expect(html).toContain("等上游");
    expect(html).toContain(">3<");
  });
});

const approval = (over: Record<string, unknown> = {}): ApprovalItem => ({
  id: "a1", kind: "tool_approval", status: "pending", session_id: "s", turn_id: null,
  harness: "codex", instance_id: null, mission_id: null, action_kind: "command",
  tool_name: "Bash", summary: "跑一条命令", detail: {}, action_hash: "h".repeat(64),
  scope_key: null, risk: "low", supports_modify: false, version: 2,
  created_at: "2026-12-21T10:00:00Z", expires_at: "2026-12-21T11:00:00Z",
  decided_at: null, decision: null, decided_by: null, decision_reason: null, consumed_at: null,
  ...over,
} as ApprovalItem);

describe("收件箱", () => {
  it("高风险复选框禁用，低风险可选", () => {
    const high = renderToStaticMarkup(<ApprovalCard ctx={ctx} onSelect={() => undefined}
      item={approval({ risk: "high" })} />);
    const low = renderToStaticMarkup(<ApprovalCard ctx={ctx} onSelect={() => undefined} item={approval()} />);
    expect(high).toContain("disabled");
    expect(high).toContain(deskText.inbox.highNoBatch);
    expect(low).not.toContain(deskText.inbox.highNoBatch);
  });

  it("使命决策摆方案和推荐，增额能填部分额度", () => {
    const html = renderToStaticMarkup(<ApprovalCard ctx={ctx} item={approval({
      kind: "budget_increase", risk: "high", summary: "要一百万",
      detail: { background: "跑到一半", cost_impact_tokens: 1_000_000,
        recommended_option_id: "b",
        options: [{ id: "a", label: "全给" }, { id: "b", label: "给一半", description: "够收尾" }] },
    })} />);
    expect(html).toContain("全给");
    expect(html).toContain("给一半");
    expect(html).toContain(deskText.inbox.recommended);
    expect(html).toContain('inputMode="numeric"');
    expect(html).toContain("跑到一半");
  });
});

describe("唤醒、预算、扩展、预飞", () => {
  it("唤醒结果说人话，错过次数摆出来", () => {
    const wake: WakeRow = {
      id: "w", owner_kind: "mission", owner_id: "m", kind: "daily", status: "active",
      timezone: "Asia/Shanghai", next_wake_at: "2026-12-22T08:00:00Z", interval_seconds: null,
      time_of_day: "08:00", weekday: null, monitor_json: null, prompt: null,
      reason: "放学摘要", user_request_id: null, catchup: "once", missed_count: 3,
      last_fired_at: "2026-12-21T08:00:00Z", last_result: "skipped_quiet_hours",
      created_at: "", updated_at: "",
    };
    const html = renderToStaticMarkup(<WakeRowView wake={wake} ownerLabel="使命甲" onPatch={() => undefined} />);
    expect(html).toContain("使命甲");
    expect(html).not.toContain(">skipped_quiet_hours<");
    expect(html).toContain("3");
    expect(html).toContain("Asia/Shanghai");
  });

  it("预算：服务端空键映射成本地化未知，零调用是空状态", () => {
    const dashboard: BudgetDashboard = {
      since: "", days: 30, total: { calls: 2, tokens: 1000, output_tokens: 200 },
      burn_rate_tokens_per_hour: 10, by_day: [{ day: "2026-12-21", calls: 2, tokens: 1000 }],
      by_harness: [{ key: "", calls: 2, tokens: 1000, output_tokens: 200,
        input_tokens: 800, cache_read_tokens: 0, cache_hit_rate: null }],
      by_provider: [], by_model: [], by_entry: [], by_mission: [], by_team: [],
      comparability_note: "各家口径不同",
    };
    const waste: WasteReview = { since: "", days: 7, top_findings: [], biggest_calls: [],
      failed_spend: { calls: 0, tokens: 0 }, note: "" };
    const html = renderToStaticMarkup(<BudgetView ctx={ctx} days={30} dashboard={dashboard} waste={waste} />);
    expect(html).not.toContain("(未知)");
    expect(html).toContain(deskText.common.unknown);
    expect(html).toContain("各家口径不同");
  });

  it("扩展：清单型明说下次运行不会真加载，MCP 环境变量只给键名", () => {
    const data: ExtensionList = {
      wired_harnesses: ["claude-code"],
      builtin: [{ id: "memory", kind: "mcp", name: "记忆桥", enabled: true, builtin: true, note: "" }],
      items: [
        { id: "e1", kind: "skill", name: "一个 Skill", harness: null, workspace_path: null,
          enabled: true, config: { content: "x" }, tools: null, last_diagnostic: null,
          runtime_injection: "catalog_only", injection_note: "只进清单", created_at: "", updated_at: "" },
        { id: "e2", kind: "mcp", name: "文件 MCP", harness: null, workspace_path: null,
          enabled: false, config: { command: "npx", args: ["x"], env: { SOME_TOKEN: "不该出现的原文" } },
          tools: ["read"], last_diagnostic: { ok: true, tools_changed: true },
          runtime_injection: "claude", injection_note: null, created_at: "", updated_at: "" },
      ],
    };
    const html = renderToStaticMarkup(<ExtensionsView ctx={ctx} data={data} />);
    expect(html).toContain("只进清单");
    expect(html).toContain("SOME_TOKEN");
    expect(html).not.toContain("不该出现的原文");
  });

  it("预飞：估算标估算，上轮实际做锚，上下文没报就写未知", () => {
    const data: Preflight = {
      estimate_id: "p", is_estimate: true, note: "服务端说明",
      components: { history: 8000, memory: 1500, draft: 100, system: 400 },
      estimated_input_tokens: 10_000,
      last_actual: { input_tokens: 9200, cache_read_tokens: 4000, cache_hit_rate: 0.43, at: "" },
      pools: [{ id: "g", scope: "global", name: "全局", hard_limit: 1_000_000, used: 10,
        reserved: 0, remaining: 999_990, period: "weekly", reset_at: null }],
      over_threshold: false, threshold_tokens: 200_000, options: [],
    };
    const html = renderToStaticMarkup(<PreflightView data={data} accuracy={[
      { estimate_id: "p0", estimated: 9000, actual_input: 9200, error_ratio: 0.98 }]} />);
    expect(html).toContain(deskText.preflight.isEstimate);
    expect(html).toContain(deskText.preflight.contextUnknown);
    expect(html).toContain("43%");
    expect(html).not.toMatch(/上下文[^<]*\d+%/);
  });
});

describe("边界", () => {
  it("面板抛错只塌自己，旁边活着", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const Boom = () => { throw new Error("面板内部炸了"); };
    // SSR 下 class 边界不会二次渲染（React 只在客户端恢复），所以直接验边界逻辑，
    // 浏览器 smoke 里再验真恢复。
    const boundary = new ErrorBoundary({ label: "预算", children: null });
    const state = ErrorBoundary.getDerivedStateFromError(new Error("面板内部炸了"));
    boundary.state = { ...boundary.state, ...state };
    const html = renderToStaticMarkup(<>{boundary.render()}<p>旁边还活着</p></>);
    expect(html).toContain("面板内部炸了");
    expect(html).toContain("旁边还活着");
    expect(() => Boom()).toThrow();
    vi.restoreAllMocks();
  });

  it("紧急停止：端点只出现在 api 定义里，开关组件全界面一个", async () => {
    const root = fileURLToPath(new URL("../../", import.meta.url));
    const files: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const e of await readdir(dir, { withFileTypes: true })) {
        if (e.isDirectory()) await walk(join(dir, e.name));
        else if (/\.(tsx?|css)$/.test(e.name) && !/\.test\./.test(e.name)) files.push(join(dir, e.name));
      }
    };
    await walk(root);
    const offenders: string[] = [];
    let innerHtml = 0;
    for (const file of files) {
      const rel = relative(root, file).replace(/\\/g, "/");
      const s = await readFile(file, "utf8");
      if (/dangerouslySetInnerHTML\s*=/.test(s)) innerHtml += 1;  // 注释里提一句不算
      if (s.includes("/security/emergency-stop") && rel !== "features/desk/api.ts") {
        offenders.push(rel);
      }
      if (/(engage|release)EmergencyStop\(/.test(s)
        && rel !== "features/desk/EmergencyStopControl.tsx" && rel !== "features/desk/api.ts") {
        offenders.push(`${rel} (calls the switch)`);
      }
    }
    expect(offenders).toEqual([]);
    expect(innerHtml).toBe(0);
  });

  it("急停状态摆谁按的和为什么", () => {
    const html = renderToStaticMarkup(<EmergencyStopView busy={false} message={null} reason=""
      onReason={() => undefined} onEngage={() => undefined} onRelease={() => undefined}
      state={{ engaged: true, engaged_at: "2026-12-21T10:00:00Z", engaged_by: "user",
        reason: "额度异常", released_at: null, released_by: null }} />);
    expect(html).toContain("额度异常");
    expect(html).toContain(deskText.estop.release);
  });
});

describe("D13 长会话窗口", () => {
  it("两千轮只渲染最近 60 轮，更早的给按钮", () => {
    const turns: TurnState[] = Array.from({ length: 2000 }, (_, i) => ({
      id: `t${i}`, ordinal: i + 1, status: "succeeded",
      userMessage: { itemId: `u${i}`, text: `第 ${i} 问` }, items: [],
      usage: null, error: null, startedAt: null, endedAt: null,
    } as unknown as TurnState));
    const session = { id: "s", title: "长会话", harness: "mock", status: "idle" } as SessionView;
    const state = { view: session, turns, memoryEvents: [], pending: [] } as unknown as SessionEventState;
    const html = renderToStaticMarkup(<MessageList session={session} sessionState={state} history="loaded" />);
    expect(html.match(/class="timeline-turn"/g)).toHaveLength(TIMELINE_WINDOW);
    expect(html).toContain(deskText.timeline.earlier("1940"));
    expect(html).toContain("第 1999 问");
    expect(html).not.toContain("第 0 问");
  });

  it("历史没读成和空会话长得不一样", () => {
    const session = { id: "s", title: "", harness: "mock", status: "idle" } as SessionView;
    const html = renderToStaticMarkup(<MessageList session={session} sessionState={undefined} history="超时了" />);
    expect(html).toContain("超时了");
    expect(html).toContain('role="alert"');
  });
});

describe("后台诊断观察面（可靠性接缝）", () => {
  it("库健康、unknown 遗留、卡住队列（不含正文）和 worker 异常一处看全", () => {
    const snap: DiagnosticsSnapshot = {
      at: "2026-12-21T05:00:00Z",
      database: {
        file: "/data/nexuscore.db",
        schema_version: 19,
        integrity: { ok: true, full: false, problems: [], foreign_key_problems: [] },
        migrated_this_start: [19],
        pre_migration_snapshot: { name: "pre.sqlite3", schema_version: 18 },
        snapshots: [{ name: "pre.sqlite3", schema_version: 18, taken_at: "2026-12-21T05:00:00Z", bytes: 1024 }],
      },
      memory_database: { exists: true, ok: true, schema_version: 6 },
      unknown: {
        turns: [{ id: "t1", session_id: "s1", started_at: "2026-12-21T04:00:00Z", ended_at: "2026-12-21T04:05:00Z" }],
        tool_calls: [{ session_id: "s1", tool: "fs.write", call_id: "c1", created_at: "2026-12-21T04:01:00Z", finished_at: "2026-12-21T04:05:00Z" }],
        wakes: [],
        tasks_in_review: [],
      },
      session_queue: [{ id: "q1234567890", session_id: "s1", position: 0, status: "held", last_error: "备份恢复后暂停", created_at: "2026-12-21T04:10:00Z" }],
      worker_errors: [{ at: "2026-12-21T04:20:00Z", worker: "wakes", phase: "tick", message: "boom" }],
      temp_cleanup_queue: [],
      emergency_stop: { engaged: false },
    };
    const html = renderToStaticMarkup(<DiagnosticsView data={snap} ctx={ctx} onExport={() => undefined} />);
    expect(html).toContain("v19");
    expect(html).toContain("v6");
    expect(html).toContain(deskText.diagnostics.queueHeld);
    expect(html).toContain("q1234567");
    expect(html).toContain("wakes");
    expect(html).toContain("boom");
    expect(html).toContain(deskText.diagnostics.exportBundle);
  });
});
