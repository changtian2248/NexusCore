// D17：smoke / interact 脚本共享的跨平台进程与浏览器工具。
//
// 这五个脚本之前各自复制了一份 Windows 专属实现：taskkill 杀进程树、
// `cmd /c pnpm dev` 起 Vite、C:\Program Files 里找浏览器、端口写死 5173。
// 结果是它们在 Linux 上根本起不来，也从没进过 CI。平台差异现在只住在
// 这一个文件里：
//   - killTree：win32 走 taskkill /T，POSIX 杀整个进程组（子进程要带
//     processGroupOptions() 的 detached:true 才是组长）；
//   - spawnVite：直接用当前 Node 跑 workspace 里的 vite 入口，不经
//     shell / pnpm，端口由参数决定（--strictPort，占用就报错而不是漂移）；
//   - findBrowser：环境变量覆盖 > PATH 扫描 > 各平台常见安装路径；
//   - vitePortFromEnv：NEXUSCORE_VITE_PORT 可覆盖，CI 和并行本地运行
//     不再抢 5173。

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** Vite dev 端口：默认 5173（和 vite.config.ts 一致），可用环境变量换。 */
export function vitePortFromEnv() {
  const raw = process.env["NEXUSCORE_VITE_PORT"];
  const port = raw === undefined || raw === "" ? 5173 : Number(raw);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`NEXUSCORE_VITE_PORT 不合法：${raw}`);
  }
  return port;
}

/** POSIX 下让子进程自成进程组，killTree 才能整组终止；win32 不需要。 */
export function processGroupOptions() {
  return process.platform === "win32" ? {} : { detached: true };
}

/** 终止自己 spawn 出来的子进程及其后代；进程已退出时什么都不做。 */
export function killTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null || child.pid === undefined) {
    return;
  }
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // 进程可能已经退出
    }
  }
}

/**
 * 起 Vite dev：当前 Node 直接跑 renderer 的 vite 入口。
 * 不经 cmd/sh 和 pnpm，信号和进程组都直接落在 Vite 本身上。
 */
export function spawnVite(root, dataDir, port) {
  const rendererDir = path.join(root, "apps", "desktop", "renderer");
  const viteEntry = path.join(rendererDir, "node_modules", "vite", "bin", "vite.js");
  if (!fs.existsSync(viteEntry)) {
    throw new Error(`找不到 Vite 入口 ${viteEntry}：先在仓库根目录跑 pnpm install`);
  }
  return spawn(
    process.execPath,
    [viteEntry, "--host", "127.0.0.1", "--port", String(port), "--strictPort"],
    {
      cwd: rendererDir,
      env: { ...process.env, NEXUSCORE_DATA_DIR: dataDir },
      stdio: ["ignore", "pipe", "pipe"],
      ...processGroupOptions(),
    },
  );
}

/** Linux CI 容器里 Chromium 的 sandbox 和 /dev/shm 经常不可用，无头要带上这两项。 */
export function headlessBrowserArgs() {
  return process.platform === "linux" ? ["--no-sandbox", "--disable-dev-shm-usage"] : [];
}

function findOnPath(names) {
  const dirs = (process.env["PATH"] ?? "").split(path.delimiter).filter(Boolean);
  const extensions =
    process.platform === "win32"
      ? (process.env["PATHEXT"] ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean)
      : [""];
  for (const name of names) {
    for (const dir of dirs) {
      for (const ext of extensions) {
        const candidate = path.join(dir, process.platform === "win32" ? name + ext.toLowerCase() : name);
        try {
          fs.accessSync(candidate, fs.constants.X_OK);
          return candidate;
        } catch {
          // 继续找
        }
      }
    }
  }
  return null;
}

/**
 * 找无头浏览器：NEXUSCORE_SMOKE_BROWSER / NEXUSCORE_BROWSER 覆盖优先，
 * 其次 PATH（Linux CI 的 google-chrome / chromium 都在这），最后常见安装路径。
 * 找不到返回 null，由调用方决定跳过还是失败。
 */
export function findBrowser() {
  for (const key of ["NEXUSCORE_INTERACT_BROWSER", "NEXUSCORE_SMOKE_BROWSER", "NEXUSCORE_BROWSER"]) {
    const override = process.env[key];
    if (override !== undefined && override !== "") {
      if (fs.existsSync(override)) return override;
      throw new Error(`${key} 指向的文件不存在：${override}`);
    }
  }
  const onPath = findOnPath([
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
    "chrome",
    "microsoft-edge",
    "msedge",
  ]);
  if (onPath !== null) return onPath;
  const known =
    process.platform === "win32"
      ? [
          "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
          path.join(process.env["LOCALAPPDATA"] ?? "", "Google", "Chrome", "Application", "chrome.exe"),
        ]
      : process.platform === "darwin"
        ? [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
          ]
        : [
            "/usr/bin/google-chrome",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/snap/bin/chromium",
            "/usr/bin/microsoft-edge",
          ];
  for (const candidate of known) {
    if (candidate.length > 0 && fs.existsSync(candidate)) return candidate;
  }
  return null;
}
