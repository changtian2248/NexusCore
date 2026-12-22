import type { FastifyInstance } from "fastify";
import { confirmAuthImportBodySchema, createAuthImportBodySchema, startLoginBodySchema } from "@nexuscore/contracts";
import { parseBody } from "../providers/routes.js";
import type { AuthService } from "./service.js";

/** A6 路由。登录是异步的：POST 拿到 attempt，前端轮询到终态。 */
export function registerAuthRoutes(app: FastifyInstance, auth: AuthService): void {
  app.get<{ Params: { harness: string } }>("/api/v1/harnesses/:harness/auth-methods", async (request) => ({
    methods: auth.methods(request.params.harness),
  }));
  app.get<{ Params: { id: string } }>("/api/v1/instances/:id/auth-probe", async (request) =>
    auth.probe(request.params.id),
  );
  app.post<{ Params: { id: string } }>("/api/v1/instances/:id/login", async (request) => {
    const body = parseBody(
      startLoginBodySchema,
      request.body,
    );
    return { attempt: auth.startLogin(request.params.id, body.method_id, body.timeout_seconds) };
  });
  app.get<{ Params: { id: string } }>("/api/v1/login-attempts/:id", async (request) => ({
    attempt: auth.getAttempt(request.params.id),
  }));
  app.get<{ Params: { id: string } }>("/api/v1/instances/:id/login-attempts", async (request) => ({
    attempts: auth.listAttempts(request.params.id),
  }));
  app.post<{ Params: { id: string } }>("/api/v1/login-attempts/:id/cancel", async (request) => ({
    attempt: auth.cancelLogin(request.params.id),
  }));
  app.post<{ Params: { id: string } }>("/api/v1/instances/:id/auth-import/plan", async (request) => {
    const body = parseBody(createAuthImportBodySchema, request.body);
    return { plan: auth.planImport(request.params.id, body.source_path) };
  });
  app.post<{ Params: { id: string } }>("/api/v1/auth-import/:id/confirm", async (request) => {
    const body = parseBody(
      confirmAuthImportBodySchema,
      request.body,
    );
    return auth.confirmImport(request.params.id, body.relative_paths, body.overwrite ?? false);
  });
}
