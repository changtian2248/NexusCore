// 服务端文案双版：Accept-Language 决定权限预设声明、能力矩阵 reason、
// 诚实状态警告、适配器描述和错误信封说哪门语言。走真实 HTTP，
// 因为要验的正是钩子把语言上下文带进深处这件事，直调函数验不到。
//
// 没带头的请求必须还是中文：CLI、脚本和旧客户端不该因为机制上线突然变英文。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { parseAcceptLanguage } from "@nexuscore/contracts";
import { HermesAdapter } from "../src/adapters/hermes.js";
import { MockAdapter } from "../src/adapters/mock.js";
import { createApp, type AppHandle } from "../src/app.js";

const TOKEN = "test-token";
const roots: string[] = [];
after(() => {
  for (const dir of roots) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败不拖垮整组 */ }
  }
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

async function boot(): Promise<{ app: AppHandle; base: string }> {
  const root = mkdtempSync(join(tmpdir(), "nexuscore-i18n-"));
  roots.push(root);
  const data = join(root, "data");
  const home = join(root, "home");
  mkdirSync(data, { recursive: true });
  mkdirSync(home, { recursive: true });
  const app = await createApp(
    {
      ...process.env,
      NEXUSCORE_DATA_DIR: data,
      NEXUSCORE_PORT: "0",
      NEXUSCORE_AUTH_TOKEN: TOKEN,
      NEXUSCORE_CT_LEAD_HARNESS: "",
      NEXUSCORE_MEMORY_HARNESS: "",
    },
    [new MockAdapter(), new HermesAdapter({ dataDir: data, homeDir: home, env: {}, platform: "linux" })],
    { teams: { startWorker: false } },
  );
  const address = app.server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("没绑上端口");
  return { app, base: `http://127.0.0.1:${address.port}` };
}

async function api(
  b: { base: string },
  path: string,
  language?: string,
  init: { method?: string; body?: unknown; token?: boolean } = {},
): Promise<{ status: number; json: Json }> {
  const headers: Record<string, string> = {};
  if (init.token !== false) headers.authorization = `Bearer ${TOKEN}`;
  if (language !== undefined) headers["accept-language"] = language;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${b.base}${path}`, {
    method: init.method ?? "GET",
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  return { status: response.status, json: (await response.json()) as Json };
}

describe("Accept-Language 解析", () => {
  it("没带头给中文，带了按偏好和 q 值挑，法语给英文", () => {
    assert.equal(parseAcceptLanguage(undefined), "zh-CN");
    assert.equal(parseAcceptLanguage(""), "zh-CN");
    assert.equal(parseAcceptLanguage("*"), "zh-CN");
    assert.equal(parseAcceptLanguage("zh-CN,zh;q=0.9,en;q=0.8"), "zh-CN");
    assert.equal(parseAcceptLanguage("en-US,en;q=0.9"), "en");
    assert.equal(parseAcceptLanguage("fr-FR,fr;q=0.9,en;q=0.5"), "en");
    assert.equal(parseAcceptLanguage("fr-FR"), "en");
    assert.equal(parseAcceptLanguage("en;q=0.2,zh-CN;q=0.9"), "zh-CN");
    assert.equal(parseAcceptLanguage("zh-TW"), "zh-CN");
  });
});

describe("服务端文案跟请求语言走", () => {
  it("权限预设的 label、降级和不支持说明都是英文的，且没把 Hermes 说得更能干", async () => {
    const b = await boot();
    try {
      const en = await api(b, "/api/v1/harnesses/hermes/permission-presets", "en-US");
      assert.equal(en.status, 200, JSON.stringify(en.json));
      const presets = Object.fromEntries(
        (en.json.presets as Json[]).map((p) => [p.preset, p]),
      ) as Record<string, Json>;
      assert.equal(presets.read_only.label, "Read only");
      assert.equal(presets.full_access.label, "Full access");
      assert.match(presets.read_only.unsupported, /read-only can't be enforced/);
      assert.match(presets.workspace.degradation, /only a label/);
      assert.doesNotMatch(JSON.stringify(en.json), /[一-鿿]/);

      // 没带头的还是中文原文，一字不改。
      const zh = await api(b, "/api/v1/harnesses/hermes/permission-presets");
      const zhPresets = Object.fromEntries(
        (zh.json.presets as Json[]).map((p) => [p.preset, p]),
      ) as Record<string, Json>;
      assert.equal(zhPresets.read_only.label, "只读");
      assert.match(zhPresets.workspace.degradation, /只是标签/);
    } finally {
      await b.app.close();
    }
  });

  it("能力矩阵 reason、历史记录、运行警告和适配器描述都跟语言走", async () => {
    const b = await boot();
    try {
      const en = await api(b, "/api/v1/harnesses", "en");
      assert.equal(en.status, 200, JSON.stringify(en.json));
      const byId = Object.fromEntries(
        (en.json.harnesses as Json[]).map((h) => [h.id, h]),
      ) as Record<string, Json>;
      assert.match(byId.mock.capability_claims.usage.reason, /simulated/);
      assert.match(byId.mock.verification.historical_note, /doesn't take part in verification/);
      assert.match(byId.mock.run_warning, /Simulated executor/);
      assert.match(byId.mock.description, /offline practice executor/);
      assert.match(byId.hermes.capability_claims.tool_approval.reason, /approval channel/);
      assert.doesNotMatch(byId.hermes.description, /[一-鿿]/);
      assert.doesNotMatch(byId.hermes.unavailable_reason ?? "", /[一-鿿]/);
      // 等级不许因为换语言动：英文版不许比中文版乐观。
      const zh = await api(b, "/api/v1/harnesses");
      const zhById = Object.fromEntries(
        (zh.json.harnesses as Json[]).map((h) => [h.id, h]),
      ) as Record<string, Json>;
      for (const id of Object.keys(byId)) {
        assert.equal(byId[id].verification.level, zhById[id].verification.level, id);
        assert.equal(byId[id].availability, zhById[id].availability, id);
        assert.equal(byId[id].recommended, zhById[id].recommended, id);
        for (const key of Object.keys(byId[id].capability_claims)) {
          assert.equal(
            byId[id].capability_claims[key].level,
            zhById[id].capability_claims[key].level,
            `${id}.${key}`,
          );
        }
      }
      assert.match(zhById.mock.run_warning, /模拟执行器/);
    } finally {
      await b.app.close();
    }
  });

  it("错误信封的 message 和 hint 是英文的，码不变；带参数的也一样", async () => {
    const b = await boot();
    try {
      const missing = await api(b, "/api/v1/teams/no-such-team", "en");
      assert.equal(missing.json.error.code, "NXC-TEAM-NOT_FOUND");
      assert.match(missing.json.error.message, /Team not found: no-such-team/);
      assert.match(missing.json.error.hint, /Check the team id/);

      const zhMissing = await api(b, "/api/v1/teams/no-such-team");
      assert.equal(zhMissing.json.error.message, "找不到团队: no-such-team");

      const route = await api(b, "/api/v1/nope", "en");
      assert.equal(route.status, 404);
      assert.match(route.json.error.message, /No such endpoint/);

      const unauthorized = await api(b, "/api/v1/harnesses", "en", { token: false });
      assert.equal(unauthorized.status, 401);
      assert.equal(unauthorized.json.error.message, "Unauthorized");
      assert.doesNotMatch(JSON.stringify(unauthorized.json), /[一-鿿]/);
    } finally {
      await b.app.close();
    }
  });

  it("并发请求不串语言", async () => {
    const b = await boot();
    try {
      const results = await Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          api(b, "/api/v1/harnesses/hermes/permission-presets", i % 2 === 0 ? "en" : "zh-CN"),
        ),
      );
      results.forEach((res, i) => {
        const label = (res.json.presets as Json[])[0].label;
        assert.equal(label, i % 2 === 0 ? "Read only" : "只读", `第 ${i} 个请求串了语言`);
      });
    } finally {
      await b.app.close();
    }
  });

  it("模型/供应商/登录声明和记忆接管出门时已解析，线上还是字符串", async () => {
    const b = await boot();
    try {
      const models = await api(b, "/api/v1/model-support", "en");
      assert.equal(models.status, 200, JSON.stringify(models.json).slice(0, 300));
      const dsh = (models.json.harnesses as Json[]).find((h) => h.harness === "dsh");
      assert.equal(typeof dsh.catalog_note, "string");
      assert.match(dsh.catalog_note, /provider/);
      assert.doesNotMatch(JSON.stringify(models.json), /[一-鿿]/);

      const providers = await api(b, "/api/v1/provider-support", "en");
      assert.equal(providers.status, 200);
      const hermes = (providers.json.harnesses as Json[]).find((h) => h.harness === "hermes");
      assert.equal(hermes.blocked_reason, null); assert.match(JSON.stringify(hermes), /key_env/);
      assert.doesNotMatch(JSON.stringify(providers.json), /[一-鿿]/);

      const auth = await api(b, "/api/v1/harnesses/codex/auth-methods", "en").catch(() => null);
      if (auth !== null && auth.status === 200) {
        assert.doesNotMatch(JSON.stringify(auth.json), /[一-鿿]/);
      }

      const takeover = await api(b, "/api/v1/memory/takeover", "en");
      assert.equal(takeover.status, 200, JSON.stringify(takeover.json).slice(0, 300));
      const hermesStatus = JSON.stringify(takeover.json);
      assert.doesNotMatch(hermesStatus, /原生记忆|有限接入|完整接管/);

      // 中文默认仍是原文，声明的诚实状态不因语言变化。
      const zhModels = await api(b, "/api/v1/model-support");
      const zhDsh = (zhModels.json.harnesses as Json[]).find((h) => h.harness === "dsh");
      assert.match(zhDsh.catalog_note, /自定义供应商/);
      assert.equal(dsh.accepts_model, zhDsh.accepts_model);
      assert.equal(dsh.evidence, zhDsh.evidence);
    } finally {
      await b.app.close();
    }
  });
});
