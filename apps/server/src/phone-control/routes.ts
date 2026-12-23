/**
 * 阶段 4：手机操控控制面管理路由（主人面 /api/v1/phone-control/*）。
 * 远端设备（nxd_）在鉴权钩子层已被拦截，只能通过 /api/v1/node-rpc/* 与 /node/ws 回传。
 */
import type { FastifyInstance } from "fastify";
import {
  ERROR_CODES,
  addBlocklistRuleBodySchema,
  completePhoneControlSessionBodySchema,
  confirmExternalActionBodySchema,
  createPhoneControlSessionBodySchema,
  decidePhoneControlAuthBodySchema,
  loc,
  reportBridgeStateBodySchema,
  reportOverlayStateBodySchema,
  stopPhoneControlSessionBodySchema,
  submitPhoneControlActionBodySchema,
} from "@nexuscore/contracts";
import { HttpError } from "../errors.js";
import type { Actor } from "../identity.js";
import type { PhoneControlService } from "./service.js";

function parseBody<T>(
  schema: { safeParse: (input: unknown) => { success: true; data: T } | { success: false; error: { issues: unknown[] } } },
  raw: unknown,
): T {
  const res = schema.safeParse(raw ?? {});
  if (!res.success) {
    throw new HttpError(
      ERROR_CODES.VALIDATION_INVALID_REQUEST,
      loc("请求参数校验失败", "Request validation failed"),
      loc("检查请求体字段", "Check request body fields"),
      { issues: res.error.issues.slice(0, 8) },
    );
  }
  return res.data;
}

function actorOf(request: unknown): Actor {
  const actor = (request as { nxcActor?: Actor }).nxcActor;
  if (actor === undefined) throw new Error("请求未经过鉴权钩子");
  return actor;
}

export function registerPhoneControlRoutes(app: FastifyInstance, phoneControl: PhoneControlService): void {
  app.get("/api/v1/phone-control/policy", async () => ({
    policy: phoneControl.policySnapshot(),
  }));

  app.get("/api/v1/phone-control/blocklist", async () => ({
    rules: phoneControl.listBlocklist(),
  }));

  app.post("/api/v1/phone-control/blocklist", async (request) => {
    const body = parseBody(addBlocklistRuleBodySchema, request.body);
    return { rule: phoneControl.addBlocklistRule(body, actorOf(request)) };
  });

  app.delete<{ Params: { packagePattern: string } }>(
    "/api/v1/phone-control/blocklist/:packagePattern",
    async (request) => phoneControl.removeBlocklistRule(request.params.packagePattern, actorOf(request)),
  );

  app.get("/api/v1/phone-control/check-app", async (request) => {
    const query = request.query as Record<string, string | undefined>;
    return phoneControl.checkAppAccess({
      package_name: query["package_name"],
      app_label: query["app_label"],
      component_name: query["component_name"],
      category: query["category"],
    });
  });

  app.get("/api/v1/phone-control/devices", async () => ({
    devices: phoneControl.listDevices(),
  }));

  app.post<{ Params: { peerId: string } }>(
    "/api/v1/phone-control/devices/:peerId/overlay",
    async (request) => {
      const body = parseBody(reportOverlayStateBodySchema, request.body);
      return { overlay: phoneControl.reportOverlayState(request.params.peerId, body, actorOf(request)) };
    },
  );

  app.post<{ Params: { peerId: string } }>(
    "/api/v1/phone-control/devices/:peerId/bridge",
    async (request) => {
      const body = parseBody(reportBridgeStateBodySchema, request.body);
      return { bridge: phoneControl.reportBridgeState(request.params.peerId, body, actorOf(request)) };
    },
  );

  app.get("/api/v1/phone-control/sessions", async (request) => {
    const query = request.query as Record<string, string | undefined>;
    const limitRaw = query["limit"] === undefined ? undefined : Number(query["limit"]);
    return {
      sessions: phoneControl.listSessions({
        ...(query["peer_id"] ? { peerId: query["peer_id"] } : {}),
        ...(query["task_id"] ? { taskId: query["task_id"] } : {}),
        ...(query["status"] ? { status: query["status"] } : {}),
        ...(limitRaw !== undefined && Number.isInteger(limitRaw) ? { limit: limitRaw } : {}),
      }),
    };
  });

  app.post("/api/v1/phone-control/sessions", async (request) => {
    const body = parseBody(createPhoneControlSessionBodySchema, request.body);
    return phoneControl.requestSession(body, actorOf(request));
  });

  app.get<{ Params: { sessionId: string } }>(
    "/api/v1/phone-control/sessions/:sessionId",
    async (request) => ({
      session: phoneControl.getSession(request.params.sessionId),
      actions: phoneControl.listActions(request.params.sessionId),
    }),
  );

  app.post<{ Params: { sessionId: string } }>(
    "/api/v1/phone-control/sessions/:sessionId/auth",
    async (request) => {
      const body = parseBody(decidePhoneControlAuthBodySchema, request.body);
      return { session: phoneControl.decideAuth(request.params.sessionId, body, actorOf(request)) };
    },
  );

  app.get<{ Params: { sessionId: string } }>(
    "/api/v1/phone-control/sessions/:sessionId/actions",
    async (request) => ({
      actions: phoneControl.listActions(request.params.sessionId),
    }),
  );

  app.post<{ Params: { sessionId: string } }>(
    "/api/v1/phone-control/sessions/:sessionId/actions",
    async (request) => {
      const body = parseBody(submitPhoneControlActionBodySchema, request.body);
      return phoneControl.submitAction(request.params.sessionId, body, actorOf(request));
    },
  );

  app.post<{ Params: { sessionId: string; actionId: string } }>(
    "/api/v1/phone-control/sessions/:sessionId/actions/:actionId/confirm-external",
    async (request) => {
      const body = parseBody(confirmExternalActionBodySchema, request.body);
      return phoneControl.confirmExternalAction(
        request.params.sessionId,
        request.params.actionId,
        body,
        actorOf(request),
      );
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    "/api/v1/phone-control/sessions/:sessionId/stop",
    async (request) => {
      const body = parseBody(stopPhoneControlSessionBodySchema, request.body);
      return { session: phoneControl.stopSession(request.params.sessionId, body, actorOf(request)) };
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    "/api/v1/phone-control/sessions/:sessionId/complete",
    async (request) => {
      const body = parseBody(completePhoneControlSessionBodySchema, request.body);
      return { session: phoneControl.completeSession(request.params.sessionId, body, actorOf(request)) };
    },
  );

  app.get("/api/v1/phone-control/audit", async (request) => {
    const query = request.query as Record<string, string | undefined>;
    const limitRaw = query["limit"] === undefined ? undefined : Number(query["limit"]);
    return {
      entries: phoneControl.listAudit({
        ...(query["peer_id"] ? { peerId: query["peer_id"] } : {}),
        ...(query["task_id"] ? { taskId: query["task_id"] } : {}),
        ...(query["session_id"] ? { sessionId: query["session_id"] } : {}),
        ...(query["stop_source"] ? { stopSource: query["stop_source"] } : {}),
        ...(limitRaw !== undefined && Number.isInteger(limitRaw) ? { limit: limitRaw } : {}),
      }),
    };
  });

  app.get<{ Params: { sessionId: string } }>(
    "/api/v1/phone-control/audit/:sessionId/events",
    async (request) => {
      const query = request.query as Record<string, string | undefined>;
      const limitRaw = query["limit"] === undefined ? undefined : Number(query["limit"]);
      return {
        events: phoneControl.listSessionAuditEvents(
          request.params.sessionId,
          limitRaw !== undefined && Number.isInteger(limitRaw) ? limitRaw : 100,
        ),
      };
    },
  );
}
