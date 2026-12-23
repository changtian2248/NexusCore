import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ADAPTER_PROTOCOL_VERSION, API_VERSION, loc, type WsServerMessage } from "@nexuscore/contracts";
import { localeFromHeader, localized, runWithLocale } from "./locale.js";
import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import { WebSocketServer, type WebSocket } from "ws";
import type { ServerConfig } from "./config.js";
import { SERVER_VERSION } from "./config.js";
import { readBuildInfo } from "./build-info.js";
import { HttpError } from "./errors.js";
import type { BackupCenter } from "./backup/service.js";
import type { DispatchService } from "./dispatch/service.js";
import type { BudgetService } from "./budget/service.js";
import type { InstallCenter } from "./install/engine.js";
import type { IsolationService } from "./isolation/service.js";
import type { MissionService } from "./missions/service.js";
import type { DecisionService } from "./missions/decisions.js";
import type { MissionBudgetService } from "./missions/budget.js";
import type { MissionEntranceService } from "./missions/entrance.js";
import type { MemoryService } from "./memory/service.js";
import type { MemoryTakeoverService } from "./memory/takeover.js";
import type { MemoryCanaryService } from "./memory/canary.js";
import type { SessionScopeBinder } from "./memory/scope-binding.js";
import type { MemoryAutomationService } from "./memory/automation.js";
import type { FreshEyesService } from "./missions/fresh-eyes.js";
import type { AgentService } from "./missions/agents.js";
import type { AgentDerivationService } from "./missions/inheritance.js";
import type { ImprovementProposalService } from "./improvements/service.js";
import type { InsightsService } from "./missions/insights.js";
import type { NotificationService } from "./notifications/service.js";
import type { ProfileService } from "./profiles/service.js";
import { registerRoutes } from "./routes.js";
import type { SessionRuntime } from "./runtime.js";
import type { TeamService } from "./teams/service.js";
import type { UiPackService } from "./ui-packs/service.js";
import type { Store } from "./db.js";
import type { IdentityService } from "./identity.js";
import type { CredentialService } from "./credentials/service.js";
import { registerProviderRoutes } from "./providers/routes.js";
import type { ProviderService } from "./providers/service.js";
import { registerAuthRoutes } from "./auth/routes.js";
import type { AuthService } from "./auth/service.js";
import type { ToolBridgeService } from "./tool-bridge/service.js";
import { registerSettingsRoutes } from "./settings/routes.js";
import { registerSchedulingRoutes, type SchedulingServices } from "./scheduling/routes.js";
import { registerQuotaCenterRoutes } from "./budget/quota-center-routes.js";
import type { QuotaCenterService } from "./budget/quota-center.js";
import { registerWorkRoutes } from "./work/routes.js";
import type { WorkService } from "./work/service.js";
import type { SettingsService } from "./settings/service.js";
import type { SecurityServices } from "./security/routes.js";
import { registerDesktopLifecycleRoutes } from "./desktop/routes.js";
import type { DesktopLifecycleService } from "./desktop/service.js";
import { registerNodeRoutes } from "./nodes/routes.js";
import type { NodeService } from "./nodes/service.js";
import type { NodeWsHub } from "./nodes/ws-hub.js";
import { registerPhoneControlRoutes } from "./phone-control/routes.js";
import type { PhoneControlService } from "./phone-control/service.js";

export interface RunningServer {
  app: FastifyInstance;
  url: string;
  close(): Promise<void>;
}

interface LiveSocket {
  ws: WebSocket;
  /** 已经发给这个连接的最大 seq。 */
  sentUpTo: number;
  /** D9：团队事件游标。null = 客户端没给，只实时（旧行为）。 */
  teamSentUpTo: number | null;
  /** D9：使命事件按使命去重。没给游标的使命只实时。 */
  missionSent: Map<string, number>;
}

export async function startServer(
  config: ServerConfig,
  runtime: SessionRuntime,
  options: {
    log?: FastifyServerOptions["logger"];
    install?: InstallCenter;
    backup?: BackupCenter;
    teams?: TeamService;
    m4?: { profiles?: ProfileService; dispatch?: DispatchService; budget?: BudgetService; isolation?: IsolationService };
    missions?: MissionService;
    ct2?: { decisions?: DecisionService; budget?: MissionBudgetService; entrance?: MissionEntranceService };
    nxm?: { memory?: MemoryService; freshEyes?: FreshEyesService; automation?: MemoryAutomationService; scopeBinder?: SessionScopeBinder; takeover?: MemoryTakeoverService; canary?: MemoryCanaryService; dataDir?: string };
    ct4?: { agents?: AgentService };
    /** D-045：可替换 UI 包服务。 */
    uiPacks?: UiPackService;
    /** D-046：软件内通知服务（CT5）。 */
    ct5?: { notifications?: NotificationService };
    /** CT6：Agent 派生/显式继承、自我改进提案、使命洞察。 */
    ct6?: {
      inheritance?: AgentDerivationService;
      improvements?: ImprovementProposalService;
      insights?: InsightsService;
    };
    /** A1：后台功能指定的执行器（null = 未配置），进 runtime 信息端点。 */
    executorAssignments?: { mission_lead: string | null; memory_automation: string | null };
    /** C1：身份凭据服务与主库（会话隐私路由用）。 */
    identity?: IdentityService;
    store?: Store;
    /** A4：供应商/实例/凭据。路由在 registerRoutes 之后注册，/api/ 鉴权钩子才罩得住。 */
    a4?: { providers: ProviderService; credentials: CredentialService; auth: AuthService };
    toolBridge?: ToolBridgeService;
    /** A5：模型目录/有效配置/连接测试/原生资产/全局默认。 */
    settings?: SettingsService;
    /** C6/C5：紧急停止、统一审计、秘密扫描名单。 */
    security?: SecurityServices;
    scheduling?: SchedulingServices;
    quotaCenter?: QuotaCenterService;
    work?: WorkService;
    desktop?: DesktopLifecycleService;
    nodes?: NodeService;
    nodeWsHub?: NodeWsHub;
    phoneControl?: PhoneControlService;
  } = {},
): Promise<RunningServer> {
  const app = Fastify({ logger: options.log ?? false, forceCloseConnections: true });

  // 语言上下文必须是最外层钩子：done 之后的所有钩子、路由和服务都在里面跑，
  // 深处的文案声明和 HttpError 才问得到这次请求要哪门语言（见 locale.ts）。
  app.addHook("onRequest", (request, _reply, done) => {
    runWithLocale(localeFromHeader(request.headers["accept-language"]), done);
  });

  app.addHook("onRequest", async (request) => {
    (request as { nxcStarted?: number }).nxcStarted = Date.now();
  });

  app.addHook("onResponse", async (request, reply) => {
    const started = (request as { nxcStarted?: number }).nxcStarted ?? Date.now();
    // 方法 + 路径 + 状态 + 耗时。不记 query（里面有 token）、不记 Authorization、不记 body。
    request.log.info(
      { status: reply.statusCode, ms: Date.now() - started },
      `${request.method} ${request.url.split("?")[0]}`,
    );
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HttpError) {
      void reply.status(error.status).send(error.toEnvelope());
      return;
    }
    const httpError = error as { statusCode?: number; code?: string };
    if (httpError.statusCode === 400 || httpError.code === "FST_ERR_CTP_INVALID_JSON_BODY") {
      void reply.status(400).send({
        error: {
          code: "NXC-VALIDATION-INVALID_REQUEST",
          message: localized(loc("请求体不是合法 JSON", "The request body isn't valid JSON")),
          hint: localized(loc("检查 Content-Type 与 JSON 语法", "Check the Content-Type and the JSON syntax")),
          details: {},
        },
      });
      return;
    }
    void reply.status(500).send({
      error: {
        code: "NXC-INTERNAL-ERROR",
        message: localized(loc("服务器内部错误", "Internal server error")),
        hint: null,
        details: {},
      },
    });
  });

  app.setNotFoundHandler((request, reply) => {
    void reply.status(404).send({
      error: {
        code: "NXC-NOT_FOUND-ROUTE",
        message: localized(loc(
          `没有这个接口：${request.method} ${request.url.split("?")[0]}`,
          `No such endpoint: ${request.method} ${request.url.split("?")[0]}`,
        )),
        hint: localized(loc("接口都在 /api/v1 下", "Every endpoint lives under /api/v1")),
        details: {},
      },
    });
  });

  await registerRoutes(app, runtime, config, options.install, options.backup, options.teams, options.m4, options.missions, options.ct2, options.nxm, options.ct4, options.uiPacks, options.ct5, options.ct6, { identity: options.identity, store: options.store, toolBridge: options.toolBridge, audit: options.security?.audit, security: options.security });
  if (options.a4) { registerProviderRoutes(app, options.a4.providers, options.a4.credentials, runtime, options.store); registerAuthRoutes(app, options.a4.auth); }
  if (options.settings) registerSettingsRoutes(app, options.settings);
  if (options.scheduling) registerSchedulingRoutes(app, options.scheduling);
  if (options.desktop) registerDesktopLifecycleRoutes(app, options.desktop);
  if (options.quotaCenter) registerQuotaCenterRoutes(app, options.quotaCenter);
  if (options.work) registerWorkRoutes(app, options.work, runtime);
  if (options.nodes) registerNodeRoutes(app, options.nodes, options.nodeWsHub);
  if (options.phoneControl) registerPhoneControlRoutes(app, options.phoneControl);

  // 本轮启动时间：runtime 信息端点与 runtime/server.json 共用同一个值。
  const startedAt = new Date().toISOString();
  // listen 成功后回填真实端口（config.port 可能是 0，由系统分配）。
  let actualPort = config.port;

  // 必须在 registerRoutes 之后注册：/api/ 的 Bearer 校验 onRequest 钩子才已生效。
  app.get("/api/v1/runtime", async () => ({
    name: "nexuscore-runtime" as const,
    server_version: SERVER_VERSION,
    api_version: API_VERSION,
    adapter_protocol_version: ADAPTER_PROTOCOL_VERSION,
    pid: process.pid,
    host: config.host,
    port: actualPort,
    started_at: startedAt,
    ws_path: "/ws" as const,
    build: readBuildInfo(),
    executor_assignments: options.executorAssignments ?? {
      mission_lead: null,
      memory_automation: null,
    },
  }));

  const sockets = new Set<LiveSocket>();
  const wss = new WebSocketServer({ noServer: true });

  app.server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url ?? "/", `http://${config.host}`);
    if (url.pathname === "/node/ws") {
      if (!options.nodeWsHub) {
        socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      options.nodeWsHub.handleUpgrade(request, socket, head, config.host);
      return;
    }
    if (url.pathname !== "/ws") {
      socket.destroy();
      return;
    }
    if (url.searchParams.get("token") !== config.token) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const afterRaw = url.searchParams.get("after_seq") ?? "0";
    const afterSeq = Number(afterRaw);
    // D9：断线重放游标。以前只有会话事件能重放，团队/使命断线就得
    // 全量重拉，还可能漏掉重拉窗口里的事。没给游标保持旧行为，
    // 老客户端不受影响。
    const teamRaw = url.searchParams.get("after_team_seq");
    const teamSeq = teamRaw === null ? null : Number(teamRaw);
    let missionCursors: Record<string, number> = {};
    try {
      const raw = url.searchParams.get("mission_cursors");
      if (raw !== null) {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        missionCursors = Object.fromEntries(Object.entries(parsed).filter(([, v]) => Number.isInteger(v) && (v as number) >= 0)) as Record<string, number>;
      }
    } catch { missionCursors = {}; }
    if (!Number.isInteger(afterSeq) || afterSeq < 0 || (teamSeq !== null && (!Number.isInteger(teamSeq) || teamSeq < 0))) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      // 客户端在服务关闭瞬间被强制断开时 ws 可能发出 error；没有监听会变成未捕获异常。
      ws.on("error", () => {
        // 客户端异常断开不应让进程崩溃。
      });
      const live: LiveSocket = { ws, sentUpTo: afterSeq, teamSentUpTo: teamSeq, missionSent: new Map(Object.entries(missionCursors)) };
      sockets.add(live);
      ws.on("close", () => sockets.delete(live));
      replay(live, runtime, options.teams, options.missions, missionCursors);
      ws.on("message", (data) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(String(data));
        } catch {
          return;
        }
        if (
          parsed !== null &&
          typeof parsed === "object" &&
          (parsed as { type?: unknown }).type === "ping"
        ) {
          ws.send(JSON.stringify({ type: "pong" } satisfies WsServerMessage));
        }
      });
    });
  });

  // 唯一的推送点。sentUpTo 挡住重放窗口里已经发过的事件。
  // 安装任务只实时广播，不进 events 表，也不动 sentUpTo / seq。
  const unsubJobs = options.install?.subscribe((job) => {
    const payload = JSON.stringify({ type: "install.job", job } satisfies WsServerMessage);
    for (const live of sockets) {
      if (live.ws.readyState === live.ws.OPEN) live.ws.send(payload);
    }
  });

  // 备份任务同样只实时广播，不进 events 表，也不动 sentUpTo / seq。
  const unsubBackup = options.backup?.subscribe((job) => {
    const payload = JSON.stringify({ type: "backup.job", job } satisfies WsServerMessage);
    for (const live of sockets) {
      if (live.ws.readyState === live.ws.OPEN) live.ws.send(payload);
    }
  });

  // 团队事件同样只实时广播，不进 events 表，也不动 sentUpTo / seq。
  const unsubTeam = options.teams?.subscribe((event) => {
    const payload = JSON.stringify({ type: "team.event", event } satisfies WsServerMessage);
    for (const live of sockets) {
      if (live.teamSentUpTo !== null && event.seq <= live.teamSentUpTo) continue;
      if (live.ws.readyState !== live.ws.OPEN) continue;
      live.ws.send(payload);
      if (live.teamSentUpTo !== null) live.teamSentUpTo = event.seq;
    }
  });

  // 使命事件同样只实时广播，不进 events 表，也不动 sentUpTo / seq。
  const unsubMission = options.missions?.subscribe((event) => {
    const payload = JSON.stringify({ type: "mission.event", event } satisfies WsServerMessage);
    for (const live of sockets) {
      const sent = live.missionSent.get(event.mission_id);
      if (sent !== undefined && event.seq <= sent) continue;
      if (live.ws.readyState !== live.ws.OPEN) continue;
      live.ws.send(payload);
      if (sent !== undefined) live.missionSent.set(event.mission_id, event.seq);
    }
  });

  // 节点与手机操控协议事件同步推送到桌面 /ws，供 Astra 前端实时刷新（不进会话 events 表）。
  const unsubNodeEvents = options.nodes?.subscribeEvents((event) => {
    const kind = event.type.startsWith("phone_control.") ? "phone_control.event" : "node.event";
    const payload = JSON.stringify({ type: kind, event } satisfies WsServerMessage);
    for (const live of sockets) {
      if (live.ws.readyState === live.ws.OPEN) live.ws.send(payload);
    }
  });

  const unsubscribe = runtime.subscribe((event) => {
    const payload = JSON.stringify({ type: "event", event } satisfies WsServerMessage);
    for (const live of sockets) {
      if (event.seq <= live.sentUpTo) continue;
      if (live.ws.readyState !== live.ws.OPEN) continue;
      live.ws.send(payload);
      live.sentUpTo = event.seq;
    }
  });

  try {
    await app.listen({ host: config.host, port: config.port });
  } catch (error) {
    unsubscribe();
    unsubJobs?.();
    unsubBackup?.();
    unsubTeam?.();
    unsubMission?.();
    unsubNodeEvents?.();
    wss.close();
    const code = (error as { code?: string }).code;
    if (code === "EADDRINUSE") {
      throw new Error(`端口 ${config.port} 已被占用，换一个 NEXUSCORE_PORT`);
    }
    throw error;
  }

  const address = app.server.address();
  actualPort = typeof address === "object" && address !== null ? address.port : config.port;

  writeRuntimeFile(config, actualPort, startedAt);

  // host 含 ":"（IPv6）时用方括号包裹，否则 URL 无法解析。
  const hostInUrl = config.host.includes(":") ? `[${config.host}]` : config.host;

  return {
    app,
    url: `http://${hostInUrl}:${actualPort}`,
    close: async () => {
      unsubscribe();
      unsubJobs?.();
      unsubBackup?.();
      unsubTeam?.();
      unsubMission?.();
      unsubNodeEvents?.();
      for (const live of sockets) live.ws.close(1001);
      wss.close();
      await app.close();
      removeRuntimeFiles(config);
    },
  };
}

function replay(live: LiveSocket, runtime: SessionRuntime, teams?: TeamService, missions?: MissionService, missionCursors: Record<string, number> = {}): void {
  if (teams !== undefined && live.teamSentUpTo !== null) {
    for (;;) {
      const events = teams.replayEvents(live.teamSentUpTo, 1000);
      if (events.length === 0) break;
      for (const event of events) {
        live.ws.send(JSON.stringify({ type: "team.event", event } satisfies WsServerMessage));
        live.teamSentUpTo = event.seq;
      }
      if (events.length < 1000) break;
    }
  }
  if (missions !== undefined && Object.keys(missionCursors).length > 0) {
    for (const event of missions.replayEvents(missionCursors)) {
      live.ws.send(JSON.stringify({ type: "mission.event", event } satisfies WsServerMessage));
      live.missionSent.set(event.mission_id, Math.max(live.missionSent.get(event.mission_id) ?? 0, event.seq));
    }
  }
  let page = runtime.eventsPage(live.sentUpTo, 1000);
  while (page.events.length > 0) {
    for (const event of page.events) {
      live.ws.send(JSON.stringify({ type: "event", event } satisfies WsServerMessage));
      live.sentUpTo = event.seq;
    }
    page = runtime.eventsPage(live.sentUpTo, 1000);
  }
  live.ws.send(
    JSON.stringify({ type: "ready", head_seq: page.head_seq } satisfies WsServerMessage),
  );
}

export const OWNER_TOKEN_FILE = "owner-token";

function writeRuntimeFile(config: ServerConfig, actualPort: number, startedAt: string): void {
  const dir = join(config.dataDir, "runtime");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* Windows 上尽力 */ }
  // C5：令牌单独一个 0600 文件，server.json 里只有指针。以前令牌
  // 明文躺在 JSON 里，任何读到 server.json 的成员进程都能自批增额。
  // 残余风险明说：同用户 shell 仍可能读到 owner-token（0600 挡的是
  // 别的用户，不是同一用户的进程）。只存内存的硬方案要桌面/CLI
  // 换一条下发通道，得青柠点头，见 docs/SECURITY_C2_C6.md。
  const tokenFile = join(dir, OWNER_TOKEN_FILE);
  writeFileSync(tokenFile, config.token, { encoding: "utf8", mode: 0o600 });
  try { chmodSync(tokenFile, 0o600); } catch { /* 同上 */ }
  const file = join(dir, "server.json");
  writeFileSync(
    file,
    JSON.stringify(
      {
        host: config.host,
        port: actualPort,
        token_file: OWNER_TOKEN_FILE,
        pid: process.pid,
        started_at: startedAt,
        api_version: API_VERSION,
        server_version: SERVER_VERSION,
      },
      null,
      2,
    ),
    { encoding: "utf8", mode: 0o600 },
  );
  try {
    chmodSync(file, 0o600);
  } catch {
    // Windows 上 chmod 只动只读位，尽力即可。
  }
}

/** C5：正常关机删令牌和 server.json。被强杀时文件会留，但令牌随进程作废。 */
function removeRuntimeFiles(config: ServerConfig): void {
  const dir = join(config.dataDir, "runtime");
  for (const name of [OWNER_TOKEN_FILE, "server.json"]) {
    try { rmSync(join(dir, name), { force: true }); } catch { /* 关机清理失败不挡退出 */ }
  }
}

export { SERVER_VERSION };
