/**
 * 环境诊断（A10）。一页看清这台机器能不能跑 NexusCore 和每个槽位，
 * 每项给实测值和「怎么修」，不给安慰话。
 *
 * 全部是真数据：随包 Node 是当前进程，系统 Node/Python 从 PATH 找并
 * 真跑 --version（这是我们自己的运行时工具，不是用户的执行器，
 * 探测执行器时不执行程序的规矩不适用于这里），磁盘走 statfs，
 * 端口真试绑，数据目录真试写。代理只报配没配和主机，不回显可能带
 * 凭据的完整 URL。
 */

import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, statfsSync, writeFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { arch as osArch, homedir, platform as osPlatform, release, totalmem, freemem } from "node:os";
import { join } from "node:path";
import {
  bundledNodeVerdicts,
  nodeEnginesVerdict,
  type DiagnosticCheck,
  type EnvironmentDiagnostics,
  type SlotCompatibility,
} from "@nexuscore/contracts";
import { findOnPath, pathDirs } from "../adapters/common/detect.js";
import type { AdapterRegistry } from "../registry.js";
import { CATALOG } from "./catalog.js";
import { findBundledNpm } from "./verify.js";
import { dirSize, readSlots } from "./slots.js";

export interface DiagnosticsDeps {
  dataDir: string;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  nodeVersion?: string;
  nodePath?: string;
  /** 服务端监听端口（诊断里报它占没占）。 */
  port?: number | null;
  /** 测试注入：跑版本命令。 */
  runVersion?: (command: string, args: string[]) => string | null;
  statfsImpl?: (path: string) => { bavail: number; bsize: number; blocks?: number };
  now?: () => string;
}

function gb(bytes: number): string {
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

function defaultRunVersion(command: string, args: string[]): string | null {
  try {
    const out = execFileSync(command, args, { timeout: 10_000, encoding: "utf8", windowsHide: true });
    return out.trim().split(/\r?\n/)[0]?.trim() || null;
  } catch {
    return null;
  }
}

/** 代理地址只留协议和主机，凭据和路径一律不回显。 */
export function redactProxy(value: string): string {
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}${url.username ? "（带凭据，已隐藏）" : ""}`;
  } catch {
    return "配了但不是合法 URL";
  }
}

async function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => {
      server.close(() => resolve(true));
    });
  });
}

export async function environmentDiagnostics(
  registry: AdapterRegistry,
  deps: DiagnosticsDeps,
): Promise<EnvironmentDiagnostics> {
  const platform = deps.platform ?? osPlatform();
  const arch = deps.arch ?? osArch();
  const env = deps.env ?? process.env;
  const nodeVersion = deps.nodeVersion ?? process.version;
  const nodePath = deps.nodePath ?? process.execPath;
  const runVersion = deps.runVersion ?? defaultRunVersion;
  const checks: DiagnosticCheck[] = [];
  const add = (check: DiagnosticCheck): void => {
    checks.push(check);
  };

  add({
    id: "os",
    label: "系统",
    status: "ok",
    detail: `${platform} ${arch}，内核 ${release()}，内存 ${gb(totalmem())}（可用 ${gb(freemem())}）`,
    fix: null,
  });

  // 随包 Node 对已知执行器的交集。开发机恰好满足交集时这项永远是绿的，
  // 所以逐家列出来——哪天随包 Node 升过头，第一眼就能看到差在哪。
  const verdicts = bundledNodeVerdicts(nodeVersion);
  const bad = verdicts.filter((verdict) => verdict.ok === false);
  add({
    id: "bundled_node",
    label: "随包 Node",
    status: bad.length === 0 ? "ok" : "error",
    detail: `${nodeVersion}（${nodePath}）。${verdicts.map((v) => `${v.harness} ${v.ok === true ? "✓" : v.ok === false ? "✗" : "?"}`).join("，")}`,
    fix:
      bad.length === 0
        ? null
        : `随包 Node 满足不了 ${bad.map((v) => `${v.sample}（要 ${v.range}）`).join("、")}。这是 NexusCore 打包的问题，更新 NexusCore；临时办法是给这些家选兼容的旧槽位版本`,
  });

  const npm = findBundledNpm(nodePath);
  add({
    id: "bundled_npm",
    label: "随包 npm",
    status: npm ? "ok" : "error",
    detail: npm ? `${npm}${runVersion(nodePath, [npm, "--version"]) ? `，版本 ${runVersion(nodePath, [npm, "--version"])}` : ""}` : "随包 Node 旁边没有 npm，一键安装会直接失败",
    fix: npm ? null : "这是打包漏带了 npm，不是你的机器缺 Node。重装最新版 NexusCore；开发环境请用官方 Node 安装（自带 npm）",
  });

  const systemNode = findOnPath(["node"], env["PATH"] ?? "", platform);
  add({
    id: "system_node",
    label: "系统 Node",
    status: systemNode ? "ok" : "unknown",
    detail: systemNode
      ? `${runVersion(systemNode, ["--version"]) ?? "版本读不到"}（${systemNode}）`
      : "PATH 上没有 node。NexusCore 用随包 Node，所以这本身不是问题",
    fix: null,
  });

  const python = findOnPath(platform === "win32" ? ["python", "py"] : ["python3", "python"], env["PATH"] ?? "", platform);
  add({
    id: "python",
    label: "Python",
    status: python ? "ok" : "warn",
    detail: python ? `${runVersion(python, ["--version"]) ?? "版本读不到"}（${python}）` : "PATH 上没有 Python 3",
    fix: python ? null : "只有 Hermes 的 runtime 形态需要它。装 Python 3（Ubuntu: sudo apt install python3），或者用 Hermes 官方入口形态",
  });

  const dirs = pathDirs(env["PATH"] ?? "");
  const missingDirs = dirs.filter((dir) => !existsSync(dir));
  const localBin = platform === "win32" ? null : join(homedir(), ".local", "bin");
  const localBinOnPath = localBin === null || dirs.includes(localBin);
  add({
    id: "path",
    label: "PATH",
    status: dirs.length === 0 ? "error" : !localBinOnPath || missingDirs.length > 0 ? "warn" : "ok",
    detail: `${dirs.length} 个目录${missingDirs.length ? `，其中 ${missingDirs.length} 个不存在` : ""}${!localBinOnPath ? "；~/.local/bin 不在 PATH 里，官方脚本装的 agy/hermes 会靠默认位置兜底找到" : ""}`,
    fix:
      dirs.length === 0
        ? "服务端没拿到 PATH，探测只能靠默认位置。从终端或桌面图标正常启动 NexusCore"
        : !localBinOnPath
          ? "把 ~/.local/bin 加进 PATH（~/.profile 里加 export PATH=\"$HOME/.local/bin:$PATH\"），终端里也能直接用这些工具"
          : null,
  });

  const proxyKeys = ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"].filter((key) => env[key]);
  const proxyValue = proxyKeys.length ? env[proxyKeys[0]!]! : null;
  const proxyBroken = proxyValue !== null && redactProxy(proxyValue).includes("不是合法");
  add({
    id: "proxy",
    label: "代理",
    status: proxyBroken ? "error" : "ok",
    detail: proxyValue ? `${proxyKeys.join("/")} = ${redactProxy(proxyValue)}` : "没配代理，安装和供应商请求直连",
    fix: proxyBroken ? "代理地址写错了，npm 和供应商请求都会失败。改成 http://主机:端口 的形态，或者去掉它" : null,
  });

  // WebView：服务端看不到桌面壳的运行时，只能按系统给已知事实，不假装测过。
  add({
    id: "webview",
    label: platform === "win32" ? "WebView2" : "WebKitGTK",
    status: "unknown",
    detail:
      platform === "win32"
        ? "桌面壳用系统 WebView2，服务端测不到它在不在。窗口白屏多半是它缺失"
        : platform === "linux"
          ? "桌面壳用 WebKitGTK，服务端测不到。窗口起不来先看 libwebkit2gtk 装没装"
          : "桌面壳用系统 WKWebView",
    fix:
      platform === "win32"
        ? "装 Microsoft Edge WebView2 Runtime（微软官网免费）"
        : platform === "linux"
          ? "Ubuntu: sudo apt install libwebkit2gtk-4.1-0"
          : null,
  });

  try {
    const stat = (deps.statfsImpl ?? ((path: string) => statfsSync(path)))(deps.dataDir);
    const free = stat.bavail * stat.bsize;
    add({
      id: "disk",
      label: "磁盘",
      status: free < 2 * 1024 ** 3 ? "error" : free < 8 * 1024 ** 3 ? "warn" : "ok",
      detail: `数据目录所在盘可用 ${gb(free)}。DSH 单槽约 1.2 GB，多槽位加 npm 缓存涨得很快`,
      fix: free < 8 * 1024 ** 3 ? "在安装中心看每个槽位占多少，删掉不用的旧槽位；npm 缓存在数据目录的 cache/npm" : null,
    });
  } catch {
    add({ id: "disk", label: "磁盘", status: "unknown", detail: "statfs 失败，读不到可用空间", fix: null });
  }

  const probeFile = join(deps.dataDir, ".nexuscore-write-probe");
  let writable = true;
  try {
    accessSync(deps.dataDir, constants.R_OK | constants.W_OK);
    writeFileSync(probeFile, "ok", "utf8");
    rmSync(probeFile, { force: true });
  } catch {
    writable = false;
  }
  add({
    id: "data_dir",
    label: "数据目录",
    status: writable ? "ok" : "error",
    detail: `${deps.dataDir}${writable ? "，可写（真写过探针文件）" : "，写不进去"}`,
    fix: writable ? null : "检查目录权限，或者用 NEXUSCORE_DATA_DIR 指到你自己的目录",
  });

  if (deps.port) {
    const free = await portFree(deps.port);
    add({
      id: "port",
      label: "服务端端口",
      status: "ok",
      detail: free
        ? `${deps.port} 现在空着（服务端还没绑，或者绑的是别的地址）`
        : `${deps.port} 被占用——多半就是 NexusCore 自己在监听，你能看到这页说明它活着`,
      fix: null,
    });
  }

  // 逐槽位：这个槽位在当前随包 Node 上能不能活。
  const slots: SlotCompatibility[] = [];
  for (const entry of CATALOG) {
    if (entry.npmPackage === null) continue;
    for (const record of readSlots(deps.dataDir, entry.id)) {
      let engines: string | null = null;
      try {
        const pkg: unknown = JSON.parse(
          readFileSync(join(record.root, "node_modules", ...entry.npmPackage.split("/"), "package.json"), "utf8"),
        );
        const raw = (pkg as { engines?: { node?: unknown } }).engines?.node;
        engines = typeof raw === "string" ? raw : null;
      } catch {
        engines = null;
      }
      const verdict = nodeEnginesVerdict(nodeVersion, engines);
      slots.push({
        harness_id: entry.id,
        slot_id: record.id,
        version: record.version || null,
        engines,
        compatible: verdict.ok,
        detail: verdict.detail,
        size_bytes: dirSize(record.root),
        locked: record.locked === true,
      });
    }
  }

  const descriptors = await registry.describeAll();
  return {
    generated_at: (deps.now ?? (() => new Date().toISOString()))(),
    platform,
    arch,
    checks,
    slots,
    harnesses: descriptors.map((descriptor) => ({
      harness_id: descriptor.id,
      installed: descriptor.installed,
      version: descriptor.version,
      detection: descriptor.detection ?? null,
      unavailable_reason: descriptor.unavailable_reason,
    })),
  };
}
