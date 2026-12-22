/**
 * 开机自启三平台后端实现（Linux XDG autostart / macOS LaunchAgent / Windows HKCU Run）。
 *
 * 硬规矩：
 *  - 默认关闭：首次安装绝不自动写入任何开机自启项；只有用户显式打开才落盘/写注册表。
 *  - 无 shell 拼接：Windows 走 `reg.exe` 参数数组，Linux/macOS 严格转义并拒绝换行/NUL。
 *  - 诚实状态：非目标平台或未找到桌面可执行文件时，绝不假装已经生效。
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

export type AutostartBackend = "xdg_desktop" | "launch_agent" | "windows_registry" | "unsupported";

export const AUTOSTART_APP_ID = "com.nexuscore.desktop";
export const AUTOSTART_REG_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
export const AUTOSTART_REG_VALUE = "NexusCore";

export interface AutostartPreference {
  enabled: boolean;
  start_minimized: boolean;
  executable: string | null;
}

export interface AutostartStatus {
  platform: NodeJS.Platform;
  backend: AutostartBackend;
  supported: boolean;
  default_enabled: false;
  enabled: boolean;
  os_registered: boolean;
  os_state: "enabled" | "disabled" | "missing_executable" | "unsupported_platform" | "error";
  target_path: string | null;
  executable: string | null;
  start_minimized: boolean;
  verified_on_host: boolean;
  note: string;
}

export interface AutostartApplyResult extends AutostartStatus {
  applied: boolean;
  error?: string;
}

export interface RegCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

export type RegRunner = (args: string[]) => RegCommandResult;

export interface AutostartManagerOptions {
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  regRunner?: RegRunner;
  desktopExecutable?: string | null;
}

export class AutostartValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AutostartValidationError";
  }
}

/** 校验可执行路径不包含控制字符，防 .desktop / plist / 命令行注入。 */
export function validateExecutablePath(executable: string): string {
  const trimmed = executable.trim();
  if (trimmed.length === 0) {
    throw new AutostartValidationError("Executable path must not be empty");
  }
  if (/[\r\n\0]/.test(trimmed)) {
    throw new AutostartValidationError("Executable path must not contain control characters");
  }
  return trimmed;
}

/** Freedesktop Exec= 字段单参数转义（Desktop Entry Specification）。 */
export function escapeDesktopExecArg(arg: string): string {
  if (/[\r\n\0]/.test(arg)) {
    throw new AutostartValidationError("Desktop entry argument must not contain control characters");
  }
  const fieldEscaped = arg.replace(/%/g, "%%");
  if (!/[\s"'\\`$;&|<>()!*?#~]/.test(arg)) return fieldEscaped;
  // Desktop Entry spec: escape quote, backtick, dollar, and backslash inside quotes.
  const escaped = fieldEscaped
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/`/g, "\\`")
    .replace(/\$/g, "\\$");
  return `"${escaped}"`;
}

export function linuxAutostartPath(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const xdg = env["XDG_CONFIG_HOME"];
  const base = xdg && xdg.trim().length > 0 && isAbsolute(xdg) ? xdg.trim() : join(home, ".config");
  return join(base, "autostart", "nexuscore.desktop");
}

export function renderLinuxDesktopEntry(opts: {
  executable: string;
  startMinimized: boolean;
  comment?: string;
}): string {
  const exe = validateExecutablePath(opts.executable);
  const execParts = [escapeDesktopExecArg(exe)];
  if (opts.startMinimized) execParts.push("--minimized");
  const comment = (opts.comment ?? "NexusCore Desktop Workbench").replace(/[\r\n\0]/g, " ");
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Version=1.0",
    "Name=NexusCore",
    `Comment=${comment}`,
    `Exec=${execParts.join(" ")}`,
    "Icon=nexuscore",
    "Terminal=false",
    "StartupNotify=false",
    "Hidden=false",
    "X-GNOME-Autostart-enabled=true",
    "Categories=Development;Utility;",
    "",
  ].join("\n");
}

export function parseLinuxDesktopEntry(content: string): { enabled: boolean; exec: string | null } {
  let hidden = false;
  let gnomeEnabled = true;
  let exec: string | null = null;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("[")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (key === "Hidden") hidden = val.toLowerCase() === "true";
    else if (key === "X-GNOME-Autostart-enabled") gnomeEnabled = val.toLowerCase() !== "false";
    else if (key === "Exec") exec = val;
  }
  return { enabled: !hidden && gnomeEnabled && exec !== null && exec.length > 0, exec };
}

function escapeXml(value: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error("Plist value must not contain control characters");
  }
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function macosLaunchAgentPath(home: string = homedir()): string {
  return join(home, "Library", "LaunchAgents", `${AUTOSTART_APP_ID}.plist`);
}

export function renderMacosLaunchAgentPlist(opts: {
  executable: string;
  startMinimized: boolean;
  label?: string;
}): string {
  const exe = validateExecutablePath(opts.executable);
  const label = opts.label ?? AUTOSTART_APP_ID;
  const programArgs = [exe, ...(opts.startMinimized ? ["--minimized"] : [])]
    .map((item) => `    <string>${escapeXml(item)}</string>`)
    .join("\n");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${escapeXml(label)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    programArgs,
    "  </array>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <false/>",
    "  <key>ProcessType</key>",
    "  <string>Interactive</string>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

export function parseMacosLaunchAgentPlist(content: string): { enabled: boolean; executable: string | null } {
  const runAtLoad = /<key>RunAtLoad<\/key>\s*<true\s*\/>/i.test(content);
  const match = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]+)<\/string>/i.exec(content);
  const rawExe = match?.[1] ?? null;
  const exe = rawExe
    ? rawExe
        .replace(/&apos;/g, "'")
        .replace(/&quot;/g, '"')
        .replace(/&gt;/g, ">")
        .replace(/&lt;/g, "<")
        .replace(/&amp;/g, "&")
    : null;
  return { enabled: runAtLoad && exe !== null && exe.length > 0, executable: exe };
}

export function windowsRunValue(executable: string, startMinimized: boolean): string {
  const exe = validateExecutablePath(executable);
  if (exe.includes('"')) {
    throw new AutostartValidationError("Windows executable path must not contain double quotes");
  }
  return startMinimized ? `"${exe}" --minimized` : `"${exe}"`;
}

export function buildWindowsRegArgs(
  action: "add" | "query" | "delete",
  data?: string,
): string[] {
  if (action === "query") {
    return ["query", AUTOSTART_REG_KEY, "/v", AUTOSTART_REG_VALUE];
  }
  if (action === "delete") {
    return ["delete", AUTOSTART_REG_KEY, "/v", AUTOSTART_REG_VALUE, "/f"];
  }
  return [
    "add",
    AUTOSTART_REG_KEY,
    "/v",
    AUTOSTART_REG_VALUE,
    "/t",
    "REG_SZ",
    "/d",
    data ?? "",
    "/f",
  ];
}

function defaultRegRunner(args: string[]): RegCommandResult {
  const result = spawnSync("reg.exe", args, {
    encoding: "utf8",
    windowsHide: true,
    timeout: 5000,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    ...(result.error ? { error: result.error.message } : {}),
  };
}

export class AutostartManager {
  private readonly platform: NodeJS.Platform;
  private readonly home: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly regRunner: RegRunner;
  private readonly desktopExecutableOverride: string | null;

  constructor(options: AutostartManagerOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.home = options.homeDir ?? options.env?.["HOME"] ?? options.env?.["USERPROFILE"] ?? homedir();
    this.env = options.env ?? process.env;
    this.regRunner = options.regRunner ?? defaultRegRunner;
    this.desktopExecutableOverride = options.desktopExecutable ?? null;
  }

  backend(): AutostartBackend {
    if (this.platform === "linux") return "xdg_desktop";
    if (this.platform === "darwin") return "launch_agent";
    if (this.platform === "win32") return "windows_registry";
    return "unsupported";
  }

  targetPath(): string | null {
    switch (this.backend()) {
      case "xdg_desktop":
        return linuxAutostartPath(this.env, this.home);
      case "launch_agent":
        return macosLaunchAgentPath(this.home);
      case "windows_registry":
        return `${AUTOSTART_REG_KEY}\\${AUTOSTART_REG_VALUE}`;
      default:
        return null;
    }
  }

  resolveExecutable(explicit?: string | null): string | null {
    const candidates: (string | null | undefined)[] = [
      explicit,
      this.desktopExecutableOverride,
      this.env["NEXUSCORE_DESKTOP_EXE"],
    ];
    for (const c of candidates) {
      if (c && c.trim().length > 0) return validateExecutablePath(c);
    }
    const platformDefaults: Partial<Record<NodeJS.Platform, string[]>> = {
      linux: ["/usr/bin/nexuscore-desktop", "/opt/nexuscore/NexusCore"],
      darwin: ["/Applications/NexusCore.app/Contents/MacOS/NexusCore"],
      win32: [
        this.env["LOCALAPPDATA"] ? join(this.env["LOCALAPPDATA"], "Programs", "NexusCore", "NexusCore.exe") : "",
        this.env["ProgramFiles"] ? join(this.env["ProgramFiles"], "NexusCore", "NexusCore.exe") : "",
      ].filter(Boolean),
    };
    for (const path of platformDefaults[this.platform] ?? []) {
      if (existsSync(path)) return path;
    }
    return null;
  }

  private readOsRegistered(): { registered: boolean; note: string; error?: string } {
    const kind = this.backend();
    if (kind === "xdg_desktop") {
      const file = linuxAutostartPath(this.env, this.home);
      if (!existsSync(file)) return { registered: false, note: `XDG autostart entry absent (${file})` };
      try {
        const parsed = parseLinuxDesktopEntry(readFileSync(file, "utf8"));
        return {
          registered: parsed.enabled,
          note: parsed.enabled ? `XDG autostart entry enabled (${file})` : `XDG autostart entry disabled (${file})`,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { registered: false, note: `XDG autostart entry unreadable (${file}): ${msg}`, error: msg };
      }
    }
    if (kind === "launch_agent") {
      const file = macosLaunchAgentPath(this.home);
      if (!existsSync(file)) return { registered: false, note: `LaunchAgent plist absent (${file})` };
      try {
        const parsed = parseMacosLaunchAgentPlist(readFileSync(file, "utf8"));
        return {
          registered: parsed.enabled,
          note: parsed.enabled
            ? `LaunchAgent plist written (${file}); login execution requires macOS verification`
            : `LaunchAgent plist present but disabled (${file})`,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { registered: false, note: `LaunchAgent plist unreadable (${file}): ${msg}`, error: msg };
      }
    }
    if (kind === "windows_registry") {
      if (process.platform !== "win32" && this.regRunner === defaultRegRunner) {
        return {
          registered: false,
          note: "Windows HKCU Run registry backend requires a Windows host (blocked on non-Windows)",
        };
      }
      const res = this.regRunner(buildWindowsRegArgs("query"));
      if (res.error) {
        return { registered: false, note: `reg.exe query failed: ${res.error}`, error: res.error };
      }
      const found = res.status === 0 && res.stdout.includes(AUTOSTART_REG_VALUE);
      return {
        registered: found,
        note: found
          ? `Windows HKCU Run value "${AUTOSTART_REG_VALUE}" present`
          : `Windows HKCU Run value "${AUTOSTART_REG_VALUE}" absent`,
      };
    }
    return { registered: false, note: `Autostart not supported on platform ${this.platform}` };
  }

  status(pref: AutostartPreference): AutostartStatus {
    const kind = this.backend();
    const osInfo = this.readOsRegistered();
    const exe = this.resolveExecutable(pref.executable);
    const verifiedOnHost =
      (kind === "xdg_desktop" && process.platform === "linux") ||
      (kind === "windows_registry" && process.platform === "win32") ||
      (kind === "launch_agent" && process.platform === "darwin");

    let osState: AutostartStatus["os_state"];
    if (kind === "unsupported") {
      osState = "unsupported_platform";
    } else if (osInfo.error) {
      osState = "error";
    } else if (osInfo.registered) {
      osState = "enabled";
    } else if (pref.enabled && exe === null) {
      osState = "missing_executable";
    } else {
      osState = "disabled";
    }

    return {
      platform: this.platform,
      backend: kind,
      supported: kind !== "unsupported",
      default_enabled: false,
      enabled: pref.enabled,
      os_registered: osInfo.registered,
      os_state: osState,
      target_path: this.targetPath(),
      executable: exe,
      start_minimized: pref.start_minimized,
      verified_on_host: verifiedOnHost && kind === "xdg_desktop",
      note: osInfo.note,
    };
  }

  apply(
    enabled: boolean,
    opts: { startMinimized?: boolean; executable?: string | null } = {},
  ): AutostartApplyResult {
    const startMinimized = opts.startMinimized ?? false;
    const exe = this.resolveExecutable(opts.executable);
    const kind = this.backend();
    const pref: AutostartPreference = { enabled, start_minimized: startMinimized, executable: exe };

    if (kind === "unsupported") {
      return { ...this.status(pref), applied: false, error: `Unsupported platform: ${this.platform}` };
    }

    if (!enabled) {
      if (kind === "xdg_desktop") {
        const file = linuxAutostartPath(this.env, this.home);
        rmSync(file, { force: true });
        return { ...this.status(pref), applied: true };
      }
      if (kind === "launch_agent") {
        const file = macosLaunchAgentPath(this.home);
        rmSync(file, { force: true });
        return { ...this.status(pref), applied: true };
      }
      if (kind === "windows_registry") {
        if (process.platform !== "win32" && this.regRunner === defaultRegRunner) {
          return { ...this.status(pref), applied: false, error: "Windows registry unavailable on non-Windows host" };
        }
        const res = this.regRunner(buildWindowsRegArgs("delete"));
        // reg delete returns non-zero when value doesn't already exist — treat absent as clean disable.
        if (res.error) {
          return { ...this.status(pref), applied: false, error: res.error };
        }
        const combined = `${res.stdout}\n${res.stderr}`;
        if (res.status !== 0 && !/unable to find|not found|找不到|不存在/i.test(combined)) {
          return { ...this.status(pref), applied: false, error: res.stderr.trim() || `reg delete exited ${res.status}` };
        }
        return { ...this.status(pref), applied: true };
      }
    }

    if (exe === null) {
      return {
        ...this.status(pref),
        applied: false,
        os_state: "missing_executable",
        error: "Desktop executable not found; pass executable path or set NEXUSCORE_DESKTOP_EXE",
      };
    }

    if (kind === "xdg_desktop") {
      const file = linuxAutostartPath(this.env, this.home);
      mkdirSync(dirname(file), { recursive: true });
      const content = renderLinuxDesktopEntry({ executable: exe, startMinimized });
      writeFileSync(file, content, { encoding: "utf8", mode: 0o644 });
      return { ...this.status(pref), applied: true };
    }
    if (kind === "launch_agent") {
      const file = macosLaunchAgentPath(this.home);
      mkdirSync(dirname(file), { recursive: true });
      const content = renderMacosLaunchAgentPlist({ executable: exe, startMinimized });
      writeFileSync(file, content, { encoding: "utf8", mode: 0o644 });
      return { ...this.status(pref), applied: true };
    }
    if (kind === "windows_registry") {
      if (process.platform !== "win32" && this.regRunner === defaultRegRunner) {
        return { ...this.status(pref), applied: false, error: "Windows registry unavailable on non-Windows host" };
      }
      const value = windowsRunValue(exe, startMinimized);
      const res = this.regRunner(buildWindowsRegArgs("add", value));
      if (res.error || res.status !== 0) {
        const msg = res.error ?? (res.stderr.trim() || `reg add exited ${res.status}`);
        return { ...this.status(pref), applied: false, error: msg };
      }
      return { ...this.status(pref), applied: true };
    }

    return { ...this.status(pref), applied: false };
  }
}
