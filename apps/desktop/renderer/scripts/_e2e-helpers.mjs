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

/**
 * Linux CI 容器里 Chromium 的 sandbox 和 /dev/shm 经常不可用，无头要带上这两项。
 * --accept-lang 钉住（--lang 单独用改不了 navigator.languages，实测过）界面语言：i18n 之后界面默认跟浏览器走，CI 的浏览器是 en-US，
 * 断言中文文案的脚本不钉语言会整片红。验英文的脚本用 NEXUSCORE_BROWSER_LANG=en-US 覆盖。
 */
export function headlessBrowserArgs() {
  const lang = process.env["NEXUSCORE_BROWSER_LANG"] || "zh-CN";
  const base = process.platform === "linux" ? ["--no-sandbox", "--disable-dev-shm-usage"] : [];
  return [...base, `--lang=${lang}`, `--accept-lang=${lang}`];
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

/**
 * DOM 子串断言的诊断版：失败时说清到底哪几串没出现 / 哪几串不该在，
 * 而不是只给一个 [FAIL] 让人猜。CI 上没有浏览器可以打开看，这就是全部线索。
 */
export function domCheck(dom, { includes = [], excludes = [] } = {}) {
  const missing = includes.filter((s) => !dom.includes(s));
  const present = excludes.filter((s) => dom.includes(s));
  const parts = [];
  if (missing.length > 0) parts.push(`缺：${missing.map((s) => JSON.stringify(s)).join("、")}`);
  if (present.length > 0) parts.push(`不该在：${present.map((s) => JSON.stringify(s)).join("、")}`);
  return { ok: parts.length === 0, detail: parts.join("；") };
}

/**
 * 设了 NEXUSCORE_SMOKE_DUMP_DIR 时把 dump 到的 DOM 落盘，方便本地复现时
 * 直接看页面渲染成了什么样。默认不写，CI 不留垃圾文件。
 */
export function saveDomDump(name, dom) {
  const dir = process.env["NEXUSCORE_SMOKE_DUMP_DIR"];
  if (dir === undefined || dir === "") return;
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, dom, "utf8");
  console.log(`  DOM 已存 ${file}`);
}

/**
 * 侧栏执行器列表对 API 真值对账（A1 诚实状态，2026-12-20 第一次 CI 真跑后改的）。
 *
 * 旧断言写死了「模拟执行器 (Mock) + 就绪」：A1 之前 mock 是正式列表里唯一
 * 「就绪」的，那正是 A1 要拆掉的假象，断言过期不说，`state-ready` 还会命中
 * dump-dom 里内联的 CSS，等于没验。现在不写死任何一家的安装情况（CI runner
 * 上装没装谁不该决定红绿），而是拿同一时刻 GET /api/v1/harnesses 的真值对账：
 *   - 侧栏行就是正式列表（真实执行器），名字和顺序都对得上，模拟执行器不在里面；
 *   - 每行状态 class 和 API 的 availability 一致；
 *   - 「就绪（已真测）」只许出现在 verification.level=e2e_verified 的行上，
 *     未验证的行必须把「未验证」写出来。
 * 只看 harness-panel 这一段，不看全 DOM：已锁定的 mock 会话在顶栏和输入框里
 * 合法出现，全局子串分不清它是从哪来的。
 */
export function harnessPanelCheck(dom, harnesses) {
  const start = dom.indexOf('class="harness-panel"');
  const end = start < 0 ? -1 : dom.indexOf("sidebar-service", start);
  if (start < 0 || end < 0) return { ok: false, detail: "DOM 里找不到侧栏 harness-panel" };
  const panel = dom.slice(start, end);
  if (!Array.isArray(harnesses) || harnesses.length === 0) {
    return { ok: false, detail: `API /harnesses 没给列表，无法对账：${JSON.stringify(harnesses)?.slice(0, 120)}` };
  }
  const isSimulated = (h) => h.kind === "simulated" || (h.kind === undefined && h.id === "mock");
  const formal = harnesses.filter((h) => !isSimulated(h));
  const simulated = harnesses.filter(isSimulated);
  // 名字进 DOM 时被 React 转义过，解回来再比。
  const unescape = (s) =>
    s.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#x27;", "'").replaceAll("&amp;", "&");
  const rows = panel.split(/class="harness-row(?=[" ])/).slice(1);
  const problems = [];
  if (rows.length !== formal.length) {
    problems.push(`侧栏 ${rows.length} 行，API 正式列表 ${formal.length} 家`);
  }
  for (const h of simulated) {
    if (panel.includes(h.name)) problems.push(`模拟执行器 ${h.name} 还在正式列表里`);
  }
  formal.forEach((h, i) => {
    const row = rows[i] ?? "";
    const name = unescape(/class="harness-name">([^<]+)/.exec(row)?.[1] ?? "");
    if (name !== h.name) problems.push(`第 ${i + 1} 行是 ${JSON.stringify(name)}，API 说 ${JSON.stringify(h.name)}`);
    if (!row.includes(`harness-state state-${h.availability}"`)) {
      problems.push(`${h.id} 的状态 class 不是 state-${h.availability}`);
    }
    const level = h.verification?.level ?? "unverified";
    if (level !== "e2e_verified" && (row.includes("state-ready") || row.includes("就绪（已真测）"))) {
      problems.push(`${h.id} 验证等级 ${level} 却显示就绪`);
    }
    if (level === "unverified" && !row.includes("未验证")) {
      problems.push(`${h.id} 未验证却没把「未验证」写出来`);
    }
    if (h.recommended === true && level !== "e2e_verified") {
      problems.push(`${h.id} 没真测过却被 API 标了 recommended`);
    }
  });
  return {
    ok: problems.length === 0,
    detail:
      problems.length > 0
        ? problems.join("；")
        : `正式列表 ${formal.map((h) => `${h.id}:${h.availability}/${h.verification?.level ?? "unverified"}`).join(" ")}`,
  };
}
