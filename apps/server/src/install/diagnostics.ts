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

import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, statfsSync, writeFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { arch as osArch, homedir, platform as osPlatform, release, totalmem, freemem } from "node:os";
import { join } from "node:path";
import {
  bundledNodeVerdicts,
  loc,
  nodeEnginesVerdict,
  type DiagnosticCheck,
  type EnvironmentDiagnostics,
  type SlotCompatibility,
} from "@nexuscore/contracts";
import { findOnPath, pathDirs } from "../adapters/common/detect.js";
import { localized } from "../locale.js";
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
export function redactProxy(value: string): { text: string; broken: boolean } {
  try {
    const url = new URL(value);
    return { text: `${url.protocol}//${url.host}${url.username ? localized(loc("（带凭据，已隐藏）", " (carries credentials, hidden)")) : ""}`, broken: false };
  } catch {
    // broken 是状态不是文案：英文界面下靠中文子串判逻辑必然判错（docs/I18N.md）。
    return { text: localized(loc("配了但不是合法 URL", "configured, but not a valid URL")), broken: true };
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
    label: localized(loc("系统", "System")),
    status: "ok",
    detail: localized(loc(`${platform} ${arch}，内核 ${release()}，内存 ${gb(totalmem())}（可用 ${gb(freemem())}）`, `${platform} ${arch}, kernel ${release()}, ${gb(totalmem())} of memory (${gb(freemem())} free)`)),
    fix: null,
  });

  // 随包 Node 对已知执行器的交集。开发机恰好满足交集时这项永远是绿的，
  // 所以逐家列出来——哪天随包 Node 升过头，第一眼就能看到差在哪。
  const verdicts = bundledNodeVerdicts(nodeVersion);
  const bad = verdicts.filter((verdict) => verdict.ok === false);
  add({
    id: "bundled_node",
    label: localized(loc("随包 Node", "Bundled Node")),
    status: bad.length === 0 ? "ok" : "error",
    detail: localized(loc(`${nodeVersion}（${nodePath}）。${verdicts.map((v) => `${v.harness} ${v.ok === true ? "✓" : v.ok === false ? "✗" : "?"}`).join("，")}`, `${nodeVersion} (${nodePath}). ${verdicts.map((v) => `${v.harness} ${v.ok === true ? "✓" : v.ok === false ? "✗" : "?"}`).join(", ")}`)),
    fix:
      bad.length === 0
        ? null
        : localized(loc(`随包 Node 满足不了 ${bad.map((v) => `${v.sample}（要 ${v.range}）`).join("、")}。这是 NexusCore 打包的问题，更新 NexusCore；临时办法是给这些家选兼容的旧槽位版本`, `The bundled Node doesn't satisfy ${bad.map((v) => `${v.sample} (needs ${v.range})`).join(", ")}. That's a NexusCore packaging problem — update NexusCore; meanwhile, pick compatible older slot versions for those harnesses`)),
  });

  const npm = findBundledNpm(nodePath);
  // 版本各探一次。以前 runVersion 写在中英两个模板串里，loc() 的两个
  // 参数都会求值，于是 npm --version 一次诊断真跑四遍、node 和 python
  // 各两遍——全是同步子进程，Windows 上一次冷启动就是一两秒，诊断页
  // 和 CLI 的 doctor 就这么白等好几秒。
  const npmVersion = npm ? runVersion(nodePath, [npm, "--version"]) : null;
  add({
    id: "bundled_npm",
    label: localized(loc("随包 npm", "Bundled npm")),
    status: !npm ? "error" : npmVersion === null ? "warn" : "ok",
    detail: !npm
      ? localized(loc("随包 Node 旁边没有 npm，一键安装会直接失败", "There's no npm next to the bundled Node, so one-click installs will fail outright"))
      : npmVersion === null
        ? localized(loc(`${npm}（--version 执行失败）`, `${npm} (--version failed)`))
        : localized(loc(`${npm}，版本 ${npmVersion}`, `${npm}, version ${npmVersion}`)),
    fix: !npm
      ? localized(loc("这是打包漏带了 npm，不是你的机器缺 Node。重装最新版 NexusCore；开发环境请用官方 Node 安装（自带 npm）", "The package forgot to include npm; your machine isn't missing Node. Reinstall the latest NexusCore, or in a development setup use an official Node install (it comes with npm)"))
      : npmVersion === null
        ? localized(loc("随包 npm 文件存在但无法运行，重装最新版 NexusCore 检查安装包完整性", "The bundled npm exists but failed to run; reinstall the latest NexusCore to verify package integrity"))
        : null,
  });

  const systemNode = findOnPath(["node"], env["PATH"] ?? "", platform);
  const systemNodeVersion = systemNode ? runVersion(systemNode, ["--version"]) : null;
  add({
    id: "system_node",
    label: localized(loc("系统 Node", "System Node")),
    status: !systemNode ? "unknown" : systemNodeVersion === null ? "warn" : "ok",
    detail: systemNode
      ? localized(loc(`${systemNodeVersion ?? "版本读不到"}（${systemNode}）`, `${systemNodeVersion ?? "version unreadable"} (${systemNode})`))
      : localized(loc("PATH 上没有 node。NexusCore 用随包 Node，所以这本身不是问题", "No node on PATH. NexusCore uses its bundled Node, so that alone isn't a problem")),
    fix: null,
  });

  const python = findOnPath(platform === "win32" ? ["python", "py"] : ["python3", "python"], env["PATH"] ?? "", platform);
  const pythonVersion = python ? runVersion(python, ["--version"]) : null;
  add({
    id: "python",
    label: "Python",
    status: !python ? "warn" : pythonVersion === null ? "warn" : "ok",
    detail: python ? localized(loc(`${pythonVersion ?? "版本读不到"}（${python}）`, `${pythonVersion ?? "version unreadable"} (${python})`)) : localized(loc("PATH 上没有 Python 3", "No Python 3 on PATH")),
    fix: python ? null : localized(loc("只有 Hermes 的 runtime 形态需要它。装 Python 3（Ubuntu: sudo apt install python3），或者用 Hermes 官方入口形态", "Only Hermes's runtime form needs it. Install Python 3 (Ubuntu: sudo apt install python3), or use Hermes's official entry point")),
  });

  const dirs = pathDirs(env["PATH"] ?? "");
  const missingDirs = dirs.filter((dir) => !existsSync(dir));
  const localBin = platform === "win32" ? null : join(homedir(), ".local", "bin");
  const localBinOnPath = localBin === null || dirs.includes(localBin);
  add({
    id: "path",
    label: "PATH",
    status: dirs.length === 0 ? "error" : !localBinOnPath || missingDirs.length > 0 ? "warn" : "ok",
    detail: localized(loc(`${dirs.length} 个目录${missingDirs.length ? `，其中 ${missingDirs.length} 个不存在` : ""}${!localBinOnPath ? "；~/.local/bin 不在 PATH 里，官方脚本装的 agy/hermes 会靠默认位置兜底找到" : ""}`, `${dirs.length} directories${missingDirs.length ? `, ${missingDirs.length} of which don't exist` : ""}${!localBinOnPath ? "; ~/.local/bin isn't on PATH, so agy/hermes from the official scripts get found through the default-location fallback" : ""}`)),
    fix:
      dirs.length === 0
        ? localized(loc("服务端没拿到 PATH，探测只能靠默认位置。从终端或桌面图标正常启动 NexusCore", "The server didn't get a PATH, so detection can only rely on default locations. Start NexusCore normally from a terminal or its desktop icon"))
        : !localBinOnPath
          ? localized(loc("把 ~/.local/bin 加进 PATH（~/.profile 里加 export PATH=\"$HOME/.local/bin:$PATH\"），终端里也能直接用这些工具", "Add ~/.local/bin to PATH (put export PATH=\"$HOME/.local/bin:$PATH\" in ~/.profile) and these tools will work in your terminal too"))
          : null,
  });

  const proxyKeys = ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"].filter((key) => env[key]);
  const proxyValue = proxyKeys.length ? env[proxyKeys[0]!]! : null;
  const proxy = proxyValue !== null ? redactProxy(proxyValue) : null;
  const proxyBroken = proxy?.broken === true;
  add({
    id: "proxy",
    label: localized(loc("代理", "Proxy")),
    status: proxyBroken ? "error" : "ok",
    detail: proxyValue ? `${proxyKeys.join("/")} = ${proxy!.text}` : localized(loc("没配代理，安装和供应商请求直连", "No proxy configured; installs and provider requests go direct")),
    fix: proxyBroken ? localized(loc("代理地址写错了，npm 和供应商请求都会失败。改成 http://主机:端口 的形态，或者去掉它", "The proxy address is wrong, and npm and provider requests will both fail. Make it http://host:port, or remove it")) : null,
  });

  // WebView：服务端看不到桌面壳的运行时，只能按系统给已知事实，不假装测过。
  add({
    id: "webview",
    label: platform === "win32" ? "WebView2" : "WebKitGTK",
    status: "unknown",
    detail:
      platform === "win32"
        ? localized(loc("桌面壳用系统 WebView2，服务端测不到它在不在。窗口白屏多半是它缺失", "The desktop shell uses the system WebView2, and the server can't tell whether it's there. A blank window usually means it's missing"))
        : platform === "linux"
          ? localized(loc("桌面壳用 WebKitGTK，服务端测不到。窗口起不来先看 libwebkit2gtk 装没装", "The desktop shell uses WebKitGTK, which the server can't test. If the window won't open, check libwebkit2gtk first"))
          : localized(loc("桌面壳用系统 WKWebView", "The desktop shell uses the system WKWebView")),
    fix:
      platform === "win32"
        ? localized(loc("装 Microsoft Edge WebView2 Runtime（微软官网免费）", "Install the Microsoft Edge WebView2 Runtime (free from Microsoft)"))
        : platform === "linux"
          ? "Ubuntu: sudo apt install libwebkit2gtk-4.1-0"
          : null,
  });

  try {
    const stat = (deps.statfsImpl ?? ((path: string) => statfsSync(path)))(deps.dataDir);
    const free = stat.bavail * stat.bsize;
    add({
      id: "disk",
      label: localized(loc("磁盘", "Disk")),
      status: free < 2 * 1024 ** 3 ? "error" : free < 8 * 1024 ** 3 ? "warn" : "ok",
      detail: localized(loc(`数据目录所在盘可用 ${gb(free)}。DSH 单槽约 1.2 GB，多槽位加 npm 缓存涨得很快`, `${gb(free)} free on the data directory's disk. One DSH slot is about 1.2 GB, and several slots plus the npm cache grow fast`)),
      fix: free < 8 * 1024 ** 3 ? localized(loc("在安装中心看每个槽位占多少，删掉不用的旧槽位；npm 缓存在数据目录的 cache/npm", "Check what each slot takes up in the install center and delete old ones you don't use; the npm cache lives in cache/npm inside the data directory")) : null,
    });
  } catch {
    add({ id: "disk", label: localized(loc("磁盘", "Disk")), status: "unknown", detail: localized(loc("statfs 失败，读不到可用空间", "statfs failed, so free space can't be read")), fix: null });
  }

  const probeFile = join(deps.dataDir, `.nexuscore-write-probe-${randomBytes(4).toString("hex")}`);
  let writable = true;
  let cleanupWarn = false;
  try {
    accessSync(deps.dataDir, constants.R_OK | constants.W_OK);
    writeFileSync(probeFile, "ok", "utf8");
  } catch {
    writable = false;
  }
  if (writable) {
    try {
      rmSync(probeFile, { force: true });
    } catch {
      cleanupWarn = true;
    }
  }
  add({
    id: "data_dir",
    label: localized(loc("数据目录", "Data directory")),
    status: !writable ? "error" : cleanupWarn ? "warn" : "ok",
    detail: !writable
      ? localized(loc(`${deps.dataDir}，写不进去`, `${deps.dataDir}, not writable`))
      : cleanupWarn
        ? localized(loc(`${deps.dataDir}，可写，但探针文件清理失败`, `${deps.dataDir}, writable, though cleaning up the probe file failed`))
        : localized(loc(`${deps.dataDir}，可写（真写过探针文件）`, `${deps.dataDir}, writable (a probe file really was written)`)),
    fix: !writable
      ? localized(loc("检查目录权限，或者用 NEXUSCORE_DATA_DIR 指到你自己的目录", "Check the directory permissions, or point NEXUSCORE_DATA_DIR at a directory of your own"))
      : cleanupWarn
        ? localized(loc(`可写但删除探针失败，检查是否有杀软占用或删除权限（${probeFile}）`, `Writable, though deleting the probe failed; check antivirus locking or delete permission (${probeFile})`))
        : null,
  });

  if (deps.port) {
    const free = await portFree(deps.port);
    add({
      id: "port",
      label: localized(loc("服务端端口", "Server port")),
      status: "ok",
      detail: free
        ? localized(loc(`${deps.port} 现在空着（服务端还没绑，或者绑的是别的地址）`, `${deps.port} is free right now (the server hasn't bound it yet, or it bound a different address)`))
        : localized(loc(`${deps.port} 被占用——多半就是 NexusCore 自己在监听，你能看到这页说明它活着`, `${deps.port} is taken — most likely NexusCore itself is listening, and you seeing this page means it's alive`)),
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
        detail: localized(verdict.detail),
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
