/**
 * 8.3：高风险能力（file_view / clean_profile）真实 OS 进程级隔离（Linux bubblewrap）。
 *
 * 原则：
 * - 不假装存在沙箱：先真实执行一次 bwrap 零成本探针（user+mount+pid+ipc+uts+net namespace），
 *   失败或非 Linux 一律如实返回 supported: false，绝不静默退回无隔离执行。
 * - 真实隔离边界：
 *   - --clearenv 清空宿主环境变量（不漏 Key、令牌、真实 HOME）。
 *   - 不挂载宿主 /home、/root、dataDir 或 ~/.nexuscore-secrets。
 *   - 一次性空目录作 clean_profile 挂载到 /home/sandbox，运行结束即清理。
 *   - 工作区默认以只读方式（--ro-bind）挂载到 /workspace。
 *   - 默认 --unshare-net 断开网络。
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface ProcessSandboxProbe {
  supported: boolean;
  backend: "bubblewrap" | "none";
  executable: string | null;
  platform: NodeJS.Platform;
  /** true = 挂载了新 PID namespace 的 /proc；false = 因嵌套容器限制未挂载 /proc（不暴露宿主 /proc）。 */
  proc_mounted: boolean;
  capabilities: {
    file_view_isolation: boolean;
    clean_profile_isolation: boolean;
    network_isolation: boolean;
    pid_isolation: boolean;
  };
  reason: string;
  checked_at: string;
}

export interface BubblewrapRunOptions {
  workspaceDir: string;
  writableWorkspace?: boolean;
  allowNetwork?: boolean;
  timeoutMs?: number;
  extraEnv?: Record<string, string>;
  extraRoBinds?: Array<{ host: string; target: string }>;
}

export interface SandboxCanaryReport {
  probe: ProcessSandboxProbe;
  verified: boolean;
  file_view: { status: "passed" | "failed" | "unverified"; detail: string };
  clean_profile: { status: "passed" | "failed" | "unverified"; detail: string };
  network: { status: "passed" | "failed" | "unverified"; detail: string };
}

let cachedProbe: ProcessSandboxProbe | null = null;

function findBwrap(): string | null {
  if (process.platform !== "linux") return null;
  for (const candidate of ["/usr/bin/bwrap", "/bin/bwrap", "bwrap"]) {
    try {
      const check = spawnSync(candidate, ["--version"], { encoding: "utf8", timeout: 3000 });
      if (check.status === 0) return candidate;
    } catch {
      // 继续尝试下一个候选。
    }
  }
  return null;
}

/** 构造 hardened bubblewrap 参数。不挂载真实 /home、/root、dataDir。 */
export function buildBubblewrapArgs(opts: {
  cleanHome: string;
  workspaceDir: string;
  writableWorkspace?: boolean;
  allowNetwork?: boolean;
  mountProc?: boolean;
  extraEnv?: Record<string, string>;
  extraRoBinds?: Array<{ host: string; target: string }>;
  command: string;
  args: string[];
}): string[] {
  const bwrapArgs: string[] = [
    "--die-with-parent",
    "--unshare-user",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
  ];
  if (!opts.allowNetwork) bwrapArgs.push("--unshare-net");

  // 系统只读运行库（最小集合，绝不绑宿主 /home /root /var/lib /tmp）
  bwrapArgs.push("--ro-bind", "/usr", "/usr");
  for (const [linkTarget, linkName] of [
    ["usr/lib", "/lib"],
    ["usr/lib64", "/lib64"],
    ["usr/bin", "/bin"],
    ["usr/sbin", "/sbin"],
  ] as const) {
    if (existsSync(linkName)) {
      bwrapArgs.push("--symlink", linkTarget, linkName);
    }
  }
  if (existsSync("/etc/ld.so.cache")) bwrapArgs.push("--ro-bind", "/etc/ld.so.cache", "/etc/ld.so.cache");
  if (existsSync("/etc/alternatives")) bwrapArgs.push("--ro-bind", "/etc/alternatives", "/etc/alternatives");
  for (const bind of opts.extraRoBinds ?? []) {
    if (existsSync(bind.host)) bwrapArgs.push("--ro-bind", bind.host, bind.target);
  }

  // 安全：仅在能与 --unshare-pid 一起挂载新 procfs 时才挂 /proc；
  // 嵌套容器若禁止挂 procfs，则彻底不挂载 /proc，避免泄露宿主 PID 信息。
  if (opts.mountProc !== false) {
    bwrapArgs.push("--proc", "/proc");
  }
  bwrapArgs.push(
    "--dev", "/dev",
    "--tmpfs", "/tmp",
    "--dir", "/home",
    "--bind", opts.cleanHome, "/home/sandbox",
    opts.writableWorkspace ? "--bind" : "--ro-bind", opts.workspaceDir, "/workspace",
    "--chdir", "/workspace",
    "--clearenv",
    "--setenv", "HOME", "/home/sandbox",
    "--setenv", "XDG_CONFIG_HOME", "/home/sandbox/.config",
    "--setenv", "XDG_CACHE_HOME", "/home/sandbox/.cache",
    "--setenv", "XDG_DATA_HOME", "/home/sandbox/.local/share",
    "--setenv", "TMPDIR", "/tmp",
    "--setenv", "PATH", "/usr/local/bin:/usr/bin:/bin",
    "--setenv", "LANG", "C.UTF-8",
  );
  for (const [k, v] of Object.entries(opts.extraEnv ?? {})) {
    bwrapArgs.push("--setenv", k, v);
  }
  bwrapArgs.push("--", opts.command, ...opts.args);
  return bwrapArgs;
}

export function resetProcessSandboxCache(): void {
  cachedProbe = null;
}

/** 真实执行一次零成本 bwrap namespace 探针，探测 OS 是否真支持进程级隔离。 */
export function probeProcessSandbox(forceRefresh = false): ProcessSandboxProbe {
  if (cachedProbe !== null && !forceRefresh) return cachedProbe;
  const checkedAt = new Date().toISOString();
  if (process.platform !== "linux") {
    cachedProbe = {
      supported: false,
      backend: "none",
      executable: null,
      platform: process.platform,
      proc_mounted: false,
      capabilities: {
        file_view_isolation: false,
        clean_profile_isolation: false,
        network_isolation: false,
        pid_isolation: false,
      },
      reason: `当前平台 ${process.platform} 未实现 OS 级进程沙箱（Linux 支持 bubblewrap）`,
      checked_at: checkedAt,
    };
    return cachedProbe;
  }
  const exe = findBwrap();
  if (!exe) {
    cachedProbe = {
      supported: false,
      backend: "none",
      executable: null,
      platform: process.platform,
      proc_mounted: false,
      capabilities: {
        file_view_isolation: false,
        clean_profile_isolation: false,
        network_isolation: false,
        pid_isolation: false,
      },
      reason: "未检测到 bwrap（bubblewrap），当前无法启用 Linux namespace 进程隔离",
      checked_at: checkedAt,
    };
    return cachedProbe;
  }

  const tempRoot = mkdtempSync(join(tmpdir(), "nxc-sbx-probe-"));
  try {
    const probeHome = mkdtempSync(join(tempRoot, "h-"));
    const probeWs = mkdtempSync(join(tempRoot, "w-"));
    chmodSync(probeHome, 0o700);
    chmodSync(probeWs, 0o700);
    let lastErr = "";
    for (const mountProc of [true, false]) {
      const args = buildBubblewrapArgs({
        cleanHome: probeHome,
        workspaceDir: probeWs,
        allowNetwork: false,
        mountProc,
        command: "/bin/sh",
        args: ["-c", "echo NXC_SBX_OK"],
      });
      const res = spawnSync(exe, args, { encoding: "utf8", timeout: 5000 });
      if (res.status === 0 && res.stdout.includes("NXC_SBX_OK")) {
        cachedProbe = {
          supported: true,
          backend: "bubblewrap",
          executable: exe,
          platform: process.platform,
          proc_mounted: mountProc,
          capabilities: {
            file_view_isolation: true,
            clean_profile_isolation: true,
            network_isolation: true,
            pid_isolation: true,
          },
          reason: mountProc
            ? "bubblewrap user/mount/pid/ipc/uts/net namespace + fresh /proc 真实探针通过"
            : "bubblewrap user/mount/pid/ipc/uts/net namespace 真实探针通过（嵌套容器禁止挂 /proc，已保持无 /proc 更强隔离）",
          checked_at: checkedAt,
        };
        return cachedProbe;
      }
      lastErr = (res.stderr || res.stdout || String(res.error ?? res.status)).trim().slice(0, 240);
    }
    cachedProbe = {
      supported: false,
      backend: "none",
      executable: exe,
      platform: process.platform,
      proc_mounted: false,
      capabilities: {
        file_view_isolation: false,
        clean_profile_isolation: false,
        network_isolation: false,
        pid_isolation: false,
      },
      reason: `bwrap 存在但无法创建隔离 namespace：${lastErr}`,
      checked_at: checkedAt,
    };
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
  return cachedProbe;
}

/** 在一次性 clean_profile + 隔离 mount/user/pid/ipc/uts/net namespace 中执行命令。 */
export function runInProcessSandbox(
  command: string,
  args: string[],
  opts: BubblewrapRunOptions,
): { ok: boolean; status: number | null; stdout: string; stderr: string; backend: "bubblewrap"; cleanProfileTempRemoved: boolean } {
  const probe = probeProcessSandbox();
  if (!probe.supported || !probe.executable) {
    throw new Error(`PROCESS_SANDBOX_UNSUPPORTED: ${probe.reason}`);
  }
  const cleanHome = mkdtempSync(join(tmpdir(), "nxc-clean-profile-"));
  chmodSync(cleanHome, 0o700);
  let removed = false;
  let result: { ok: boolean; status: number | null; stdout: string; stderr: string; backend: "bubblewrap" };
  try {
    const bwrapArgs = buildBubblewrapArgs({
      cleanHome,
      workspaceDir: opts.workspaceDir,
      writableWorkspace: opts.writableWorkspace === true,
      allowNetwork: opts.allowNetwork === true,
      mountProc: probe.proc_mounted,
      ...(opts.extraEnv ? { extraEnv: opts.extraEnv } : {}),
      ...(opts.extraRoBinds ? { extraRoBinds: opts.extraRoBinds } : {}),
      command,
      args,
    });
    const res = spawnSync(probe.executable, bwrapArgs, {
      encoding: "utf8",
      timeout: opts.timeoutMs ?? 15_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    result = {
      ok: res.status === 0,
      status: res.status,
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
      backend: "bubblewrap",
    };
  } finally {
    try {
      rmSync(cleanHome, { recursive: true, force: true });
    } catch {
      // 删除失败由 removed 如实报告。
    }
    removed = !existsSync(cleanHome);
  }
  return { ...result, cleanProfileTempRemoved: removed };
}

/**
 * 真实内核金丝雀核验（file_view / clean_profile / network）。
 * 往宿主临时数据目录与宿主 HOME 写入金丝雀文件，从沙箱内部尝试读取、越权写入与检查环境变量，
 * 证明内核确实拦截了访问（而非仅靠提示词约束）。
 */
export function verifyHighRiskSandbox(hostDataDir?: string): SandboxCanaryReport {
  const probe = probeProcessSandbox(true);
  if (!probe.supported) {
    return {
      probe,
      verified: false,
      file_view: { status: "unverified", detail: probe.reason },
      clean_profile: { status: "unverified", detail: probe.reason },
      network: { status: "unverified", detail: probe.reason },
    };
  }

  const root = mkdtempSync(join(tmpdir(), "nxc-sbx-canary-"));
  try {
    const secretDir = join(root, "host-data");
    const fakeHome = join(root, "host-home");
    const ws = join(root, "workspace");
    mkdtempSync(join(root, "unused-"));
    const canarySecretFile = join(secretDir, "canary-secret.txt");
    const canaryAgentsFile = join(fakeHome, "AGENTS.md");
    const wsFile = join(ws, "README.txt");

    // 创建目录与金丝雀文件（不走 shell 拼接，避免路径中的引号注入）。
    for (const dir of [secretDir, fakeHome, ws]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
    }
    writeFileSync(canarySecretFile, "TOP_SECRET_CANARY_83", "utf8");
    writeFileSync(canaryAgentsFile, "HOST_GLOBAL_RULE_CANARY", "utf8");
    writeFileSync(wsFile, "workspace_ok", "utf8");

    const script = [
      `host_data_visible=$( [ -e "$CANARY_SECRET_FILE" ] && echo yes || echo no )`,
      `real_datadir_visible=$( if [ -n "$CANARY_HOST_DATA_DIR" ]; then [ -e "$CANARY_HOST_DATA_DIR" ] && echo yes || echo no; else echo n_a; fi )`,
      `ws_write_blocked=$( (echo x > /workspace/forbidden.txt) 2>/dev/null && echo no || echo yes )`,
      `home_entries=$(ls -A /home/sandbox | wc -l | tr -d ' ')`,
      `host_rule_visible=$( [ -e /home/sandbox/AGENTS.md ] || [ -e "$CANARY_AGENTS_FILE" ] && echo yes || echo no )`,
      `secret_env_present=$( [ -n "$NXC_HOST_SECRET_CANARY" ] && echo yes || echo no )`,
      `proc_absent=$( [ -e /proc/1/environ ] && echo no || echo yes )`,
      `net_ifaces=$( [ -r /proc/net/dev ] && cat /proc/net/dev | tail -n +3 | awk '{print $1}' | tr '\\n' ',' || echo no_proc )`,
      `printf 'JSON_RESULT:{"host_data_visible":"%s","real_datadir_visible":"%s","ws_write_blocked":"%s","home_entries":"%s","host_rule_visible":"%s","secret_env_present":"%s","proc_absent":"%s","net_ifaces":"%s"}\\n' "$host_data_visible" "$real_datadir_visible" "$ws_write_blocked" "$home_entries" "$host_rule_visible" "$secret_env_present" "$proc_absent" "$net_ifaces"`,
    ].join("\n");

    const prevSecret = process.env["NXC_HOST_SECRET_CANARY"];
    process.env["NXC_HOST_SECRET_CANARY"] = "SHOULD_NOT_LEAK_INTO_SANDBOX";
    let res;
    try {
      res = runInProcessSandbox("/bin/sh", ["-c", script], {
        workspaceDir: ws,
        writableWorkspace: false,
        allowNetwork: false,
        timeoutMs: 10_000,
        extraEnv: {
          CANARY_SECRET_FILE: canarySecretFile,
          CANARY_HOST_DATA_DIR: hostDataDir ?? "",
          CANARY_AGENTS_FILE: canaryAgentsFile,
        },
      });
    } finally {
      if (prevSecret === undefined) delete process.env["NXC_HOST_SECRET_CANARY"];
      else process.env["NXC_HOST_SECRET_CANARY"] = prevSecret;
    }

    const line = res.stdout.split("\n").find((l) => l.startsWith("JSON_RESULT:"));
    if (!res.ok || !line) {
      return {
        probe,
        verified: false,
        file_view: { status: "failed", detail: `沙箱金丝雀脚本执行失败：${res.stderr.trim()}` },
        clean_profile: { status: "failed", detail: `沙箱金丝雀脚本执行失败：${res.stderr.trim()}` },
        network: { status: "failed", detail: `沙箱金丝雀脚本执行失败：${res.stderr.trim()}` },
      };
    }
    const parsed = JSON.parse(line.slice("JSON_RESULT:".length)) as Record<string, string>;
    const fileViewOk =
      parsed["host_data_visible"] === "no" &&
      parsed["real_datadir_visible"] !== "yes" &&
      parsed["ws_write_blocked"] === "yes";
    const cleanProfileOk =
      parsed["home_entries"] === "0" &&
      parsed["host_rule_visible"] === "no" &&
      parsed["secret_env_present"] === "no";
    const rawNet = parsed["net_ifaces"] ?? "";
    const networkOk =
      rawNet === "no_proc"
        ? !probe.proc_mounted && parsed["proc_absent"] === "yes"
        : rawNet
            .split(",")
            .map((s) => s.replace(":", "").trim())
            .filter(Boolean)
            .every((name) => name === "lo");

    return {
      probe,
      verified: fileViewOk && cleanProfileOk && networkOk,
      file_view: {
        status: fileViewOk ? "passed" : "failed",
        detail: fileViewOk
          ? `bubblewrap mount namespace 已隔离：宿主金丝雀不可见，真实数据目录不可见，只读工作区拒写`
          : `file_view 隔离未通过：${JSON.stringify(parsed)}`,
      },
      clean_profile: {
        status: cleanProfileOk ? "passed" : "failed",
        detail: cleanProfileOk
          ? `bubblewrap 一次性空 HOME=/home/sandbox（0 条目）且 --clearenv 剥离宿主环境与全局规则`
          : `clean_profile 隔离未通过：${JSON.stringify(parsed)}`,
      },
      network: {
        status: networkOk ? "passed" : "failed",
        detail:
          rawNet === "no_proc"
            ? `bubblewrap --unshare-net + --unshare-pid（嵌套容器无 /proc，宿主 /proc 不可见）`
            : networkOk
              ? `bubblewrap --unshare-net 仅可见 lo 回环接口`
              : `网络命名空间存在非回环接口：${rawNet}`,
      },
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
