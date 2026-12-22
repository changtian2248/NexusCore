import {
  HARNESS_MODEL_SUPPORT,
  HARNESS_NATIVE_SUPPORT,
  modelSupportView,
  nativeSupportView,
  bindMemberInstanceBodySchema,
  connectionTestBodySchema,
  nativeImportConfirmBodySchema,
  nativeImportPlanBodySchema,
  patchGlobalDefaultsBodySchema,
} from "@nexuscore/contracts";
import type { FastifyInstance } from "fastify";
import { parseBody } from "../providers/routes.js";
import { currentLocale } from "../locale.js";
import type { SettingsService } from "./service.js";

/**
 * A5 路由。和 A4/A6 一样放在功能目录里、在 registerRoutes 之后注册，
 * /api/ 鉴权钩子罩得住；这些全是 owner 端点，会话凭据进不来。
 */
export function registerSettingsRoutes(app: FastifyInstance, settings: SettingsService): void {
  /* 声明：界面按它说清每家能配什么、目录为什么不全 */
  app.get("/api/v1/model-support", async () => ({
    harnesses: Object.values(HARNESS_MODEL_SUPPORT).map((support) => modelSupportView(support, currentLocale())),
    native: Object.values(HARNESS_NATIVE_SUPPORT).map((support) => nativeSupportView(support, currentLocale())),
  }));

  /* 模型目录与真实能力 */
  app.get<{ Params: { harness: string }; Querystring: { slot?: string } }>(
    "/api/v1/harnesses/:harness/capabilities",
    async (request) => settings.harnessCapabilities(request.params.harness, request.query.slot ?? null),
  );
  app.get<{ Params: { harness: string } }>("/api/v1/harnesses/:harness/model-catalog", async (request) =>
    settings.modelCatalog(request.params.harness, null),
  );
  app.get<{ Params: { id: string } }>("/api/v1/instances/:id/capabilities", async (request) =>
    settings.instanceCapabilities(request.params.id),
  );
  app.get<{ Params: { id: string } }>("/api/v1/instances/:id/model-catalog", async (request) =>
    settings.instanceModelCatalog(request.params.id),
  );
  app.get<{ Params: { id: string } }>("/api/v1/instances/:id/effective-config", async (request) =>
    settings.effectiveConfig(request.params.id),
  );

  /* 连接测试三档。真实调用没确认只回费用说明，服务端这一层就拦。 */
  app.post<{ Params: { id: string } }>("/api/v1/instances/:id/connection-test", async (request) => {
    const body = parseBody(connectionTestBodySchema, request.body);
    return settings.connectionTest(request.params.id, body.tier, {
      ...(body.confirm_real_call !== undefined ? { confirm_real_call: body.confirm_real_call } : {}),
      ...(body.model !== undefined ? { model: body.model } : {}),
    });
  });

  /* 原生资产 */
  app.get<{ Params: { id: string }; Querystring: { workspace?: string } }>(
    "/api/v1/instances/:id/native-assets",
    async (request) => settings.nativeAssets(request.params.id, request.query.workspace ?? null),
  );
  app.post<{ Params: { id: string } }>("/api/v1/instances/:id/native-assets/import/plan", async (request) => {
    const body = parseBody(nativeImportPlanBodySchema, request.body);
    return { plan: settings.planNativeImport(request.params.id, body.source_path) };
  });
  app.post<{ Params: { id: string } }>("/api/v1/native-import/:id/confirm", async (request) => {
    const body = parseBody(nativeImportConfirmBodySchema, request.body);
    return settings.confirmNativeImport(request.params.id, body.relative_paths, body.overwrite ?? false);
  });

  /* 原生终端兜底 */
  app.get<{ Params: { id: string } }>("/api/v1/instances/:id/terminal-command", async (request) =>
    settings.terminalCommand(request.params.id),
  );

  /* 全局默认 */
  app.get("/api/v1/settings/defaults", async () => ({ defaults: settings.globalDefaults() }));
  app.patch("/api/v1/settings/defaults", async (request) => ({
    defaults: settings.patchGlobalDefaults(parseBody(patchGlobalDefaultsBodySchema, request.body)),
  }));

  /* 团队成员引用实例 */
  app.get<{ Params: { id: string } }>("/api/v1/team-members/:id/instance", async (request) =>
    settings.memberInstance(request.params.id),
  );
  app.put<{ Params: { id: string } }>("/api/v1/team-members/:id/instance", async (request) => {
    const body = parseBody(bindMemberInstanceBodySchema, request.body);
    return settings.bindMemberInstance(request.params.id, body.instance_id);
  });
  app.delete<{ Params: { id: string } }>("/api/v1/team-members/:id/instance", async (request) =>
    settings.unbindMemberInstance(request.params.id),
  );
}
