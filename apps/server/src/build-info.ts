/**
 * D19 构建信息：用户装的是哪份代码，要能对齐到 commit。
 *
 * 打包脚本（scripts/package/build-info.mjs）在 staging 时把
 * resources/build-info.json 写进安装包：版本、git commit、工作区是否
 * 脏、构建时间、平台和工具链版本。服务端和 CLI 都读同一份——
 * `nexuscore version`、GET /api/v1/runtime 和界面关于页报的是同一个
 * commit，不会出现三处三个说法。
 *
 * 开发目录里没有这份文件，那就如实回 null（「开发构建，未打包」），
 * 不许编一个 commit 充数。NEXUSCORE_BUILD_INFO 可以显式指一份，
 * 测试和特殊布局用。
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface BuildInfo {
  version: string;
  commit: string | null;
  dirty: boolean | null;
  built_at: string;
  platform: string;
  toolchain: Record<string, string>;
}

let cached: BuildInfo | null | undefined;

function parse(raw: string): BuildInfo | null {
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (typeof value["version"] !== "string" || typeof value["built_at"] !== "string") return null;
    const toolchain: Record<string, string> = {};
    if (value["toolchain"] !== null && typeof value["toolchain"] === "object") {
      for (const [key, entry] of Object.entries(value["toolchain"] as Record<string, unknown>)) {
        if (typeof entry === "string") toolchain[key] = entry;
      }
    }
    return {
      version: value["version"],
      commit: typeof value["commit"] === "string" ? value["commit"] : null,
      dirty: typeof value["dirty"] === "boolean" ? value["dirty"] : null,
      built_at: value["built_at"],
      platform: typeof value["platform"] === "string" ? value["platform"] : "",
      toolchain,
    };
  } catch {
    return null;
  }
}

export function readBuildInfo(env: NodeJS.ProcessEnv = process.env): BuildInfo | null {
  const override = env["NEXUSCORE_BUILD_INFO"];
  if (override !== undefined && override !== "") {
    try {
      return parse(readFileSync(resolve(override), "utf8"));
    } catch {
      return null;
    }
  }
  if (cached !== undefined) return cached;
  const here = dirname(fileURLToPath(import.meta.url));
  // 打包布局：resources/app/runtime/dist/build-info.js，文件在 resources/。
  // 其余候选是给便携包挪位和本地 staging 直跑留的，找不到就是开发构建。
  const candidates = [
    join(here, "..", "..", "..", "build-info.json"),
    join(here, "..", "..", "build-info.json"),
    join(here, "..", "build-info.json"),
  ];
  cached = null;
  for (const candidate of candidates) {
    try {
      const parsed = parse(readFileSync(candidate, "utf8"));
      if (parsed !== null) {
        cached = parsed;
        break;
      }
    } catch {
      // 没有就是开发构建，继续看下一个候选。
    }
  }
  return cached;
}
