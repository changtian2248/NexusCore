import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * 按 A2 真实安装布局写一个槽位。A11 之后装后校验会查结构特征，
 * 旧夹具那种「空入口 + package.json」会被正确地判成空壳，所以假 npm
 * 也得装出像样的东西：claude 的原生二进制、mcode 的原生绑定、
 * codex 的平台包、dsh 的 headless 包。
 */
export function writeRealisticSlot(
  prefix: string,
  pkgName: string,
  version: string,
  platform: NodeJS.Platform = process.platform,
): void {
  const shortName = pkgName.split("/").pop() ?? pkgName;
  const dir = join(prefix, "node_modules", ...pkgName.split("/"));
  const entryRel =
    shortName === "dsh"
      ? join("lib", "bin.js")
      : shortName === "codex"
        ? join("bin", "codex.js")
        : shortName === "claude-code"
          ? join("bin", "claude.exe")
          : "cli.js";
  mkdirSync(join(dir, dirname(entryRel)), { recursive: true });
  const entry = join(dir, entryRel);
  if (shortName === "claude-code") {
    // 原生二进制的体积门槛是 1MB；内容是填充，探针在测试里注入。
    writeFileSync(entry, Buffer.alloc(1024 * 1024 + 16, 7));
    chmodSync(entry, 0o755);
  } else {
    writeFileSync(entry, `#!/usr/bin/env node\nconsole.log("${version}");\n`);
    chmodSync(entry, 0o755); // npm 给 bin 入口可执行位
  }
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: pkgName,
      version,
      bin: { [shortName === "claude-code" ? "claude" : shortName]: `./${entryRel.replaceAll("\\", "/")}` },
    }),
  );
  if (shortName === "code") {
    const binding = join(prefix, "node_modules", "better-sqlite3", "build", "Release");
    mkdirSync(binding, { recursive: true });
    writeFileSync(join(binding, "better_sqlite3.node"), "native");
  }
  if (shortName === "codex") {
    const osName = platform === "win32" ? "win32" : platform === "darwin" ? "darwin" : "linux";
    const bin = join(prefix, "node_modules", "@openai", `codex-${osName}-x64`, "vendor", "x86_64-test", "bin");
    mkdirSync(bin, { recursive: true });
    const exe = join(bin, platform === "win32" ? "codex.exe" : "codex");
    writeFileSync(exe, "native");
    chmodSync(exe, 0o755);
  }
  if (shortName === "dsh") {
    const headless = join(prefix, "node_modules", "@deepseek-ai", "dsh-headless", "lib");
    mkdirSync(headless, { recursive: true });
    writeFileSync(join(headless, "..", "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh-headless", version }));
    writeFileSync(join(headless, "startup.js"), 'const flags = ["--json", "--session-id", "--permission-mode"];\n');
    writeFileSync(join(headless, "index.js"), "export {};\n");
  }
}

/** 测试用的装后探针：真探针有专门的测试拿真实布局验，这里不跑填充文件。 */
export const okProbe = async (): Promise<{ code: number; output: string }> => ({
  code: 0,
  output: "1.2.0 (test probe)\n",
});
