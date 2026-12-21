/**
 * 9.1：额度中心 REST 路由（主人面，UI 包/团队身份/工具令牌不可达）。
 */
import type { FastifyInstance } from "fastify";
import {
  ERROR_CODES,
  enterCooldownBodySchema,
  loc,
  upsertQuotaWindowBodySchema,
} from "@nexuscore/contracts";
import { HttpError } from "../errors.js";
import type { QuotaCenterService } from "./quota-center.js";

function parseBody<T>(schema: { safeParse(v: unknown): { success: true; data: T } | { success: false; error: { issues: Array<{ message: string; path: Array<string | number> }> } } }, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new HttpError(
      ERROR_CODES.VALIDATION_INVALID_REQUEST,
      loc("请求体不合法", "Invalid request body"),
      loc("检查字段名、取值范围与来源枚举", "Check field names, ranges, and source enum"),
      { issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) },
    );
  }
  return parsed.data;
}

export function registerQuotaCenterRoutes(app: FastifyInstance, quotaCenter: QuotaCenterService): void {
  app.get("/api/v1/quota-center", async () => quotaCenter.snapshot());

  app.get("/api/v1/quota-center/windows", async () => ({ windows: quotaCenter.listWindows() }));

  app.post("/api/v1/quota-center/windows", async (request, reply) => {
    const body = parseBody(upsertQuotaWindowBodySchema, request.body);
    return reply.status(201).send({ window: quotaCenter.upsertWindow(body) });
  });

  app.delete<{ Params: { id: string } }>("/api/v1/quota-center/windows/:id", async (request) => {
    quotaCenter.deleteWindow(decodeURIComponent(request.params.id));
    return { deleted: true };
  });

  app.get("/api/v1/quota-center/cooldowns", async () => ({ cooldowns: quotaCenter.listCooldowns() }));

  app.post("/api/v1/quota-center/cooldowns", async (request, reply) => {
    const body = parseBody(enterCooldownBodySchema, request.body);
    return reply.status(201).send({ cooldown: quotaCenter.enterCooldown(body) });
  });

  app.post<{ Params: { id: string } }>("/api/v1/quota-center/cooldowns/:id/clear", async (request) =>
    quotaCenter.clearCooldown(decodeURIComponent(request.params.id)),
  );

  app.post("/api/v1/quota-center/tick", async () => quotaCenter.tick());
}
