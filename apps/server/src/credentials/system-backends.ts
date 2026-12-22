import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ERROR_CODES, type CredentialBackendInfo } from "@nexuscore/contracts";
import { HttpError } from "../errors.js";
import { writeFileAtomicRestricted, type SecretBackend } from "./backend.js";
import { loc, type LocalizedText } from "@nexuscore/contracts";
import { localized } from "../locale.js";

/**
 * 系统凭据库：Linux Secret Service 和 Windows DPAPI（A4）。
 *
 * 两条路都守同一条规矩：明文只走子进程的 stdin，绝不进 argv。
 * `secret-tool store` 本来就从 stdin 读；DPAPI 这边用 PowerShell 调
 * ProtectedData，脚本本身在 argv 里（里面没有秘密），秘密走 stdin。
 * Windows 的 cmdkey 因此被排除——它只能把密码放参数里。
 *
 * 验证状态老实记：开发机是 Ubuntu 且没有 secret-tool 和 D-Bus 会话，
 * 所以这两条路在本机都没真跑过。Secret Service 的命令拼写和 stdin
 * 协议有测试用替身脚本钉着，DPAPI 只有脚本构造测试。`verified_here`
 * 要等这台机器上真完成一次存取往返才变 true，不靠「代码写完了」。
 */

export interface CommandRunner {
  (command: string, args: string[], input: string | null, timeoutMs: number): string;
}

const defaultRunner: CommandRunner = (command, args, input, timeoutMs) =>
  execFileSync(command, args, {
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
    ...(input === null ? { stdio: ["ignore", "pipe", "pipe"] as const } : { input }),
  });

function which(name: string, env: NodeJS.ProcessEnv): string | null {
  const pathValue = env["PATH"] ?? "";
  const exts = process.platform === "win32" ? ["", ".exe", ".cmd"] : [""];
  for (const dir of pathValue.split(process.platform === "win32" ? ";" : ":")) {
    if (dir === "") continue;
    for (const ext of exts) {
      const candidate = join(dir, `${name}${ext}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/* ------------------------------------------------------- Linux Secret Service */

export class SecretServiceBackend implements SecretBackend {
  readonly id = "linux_secret_service" as const;
  private readonly runner: CommandRunner;
  private readonly binary: string | null;
  private readonly hasSessionBus: boolean;
  private probed: { ok: boolean; reason: LocalizedText | null } | null = null;
  private roundTripOk = false;
  private readonly platform: NodeJS.Platform;

  constructor(options: { env?: NodeJS.ProcessEnv; runner?: CommandRunner; binary?: string; platform?: NodeJS.Platform } = {}) {
    this.platform = options.platform ?? process.platform;
    const env = options.env ?? process.env;
    this.runner = options.runner ?? defaultRunner;
    this.binary = options.binary ?? which("secret-tool", env);
    this.hasSessionBus = (env["DBUS_SESSION_BUS_ADDRESS"] ?? "") !== "";
  }

  private probe(): { ok: boolean; reason: LocalizedText | null } {
    if (this.probed !== null && this.probed.ok) return this.probed;
    if (this.platform !== "linux") {
      this.probed = { ok: false, reason: loc("只有 Linux 上有 Secret Service", "Secret Service exists only on Linux") };
      return this.probed;
    }
    if (this.binary === null) {
      this.probed = { ok: false, reason: loc("没装 libsecret 的 secret-tool", "libsecret's secret-tool isn't installed") };
      return this.probed;
    }
    if (!this.hasSessionBus) {
      this.probed = {
        ok: false,
        reason: loc("没有 D-Bus 会话（DBUS_SESSION_BUS_ADDRESS 为空），多半是无桌面或服务没在桌面会话里跑", "There's no D-Bus session (DBUS_SESSION_BUS_ADDRESS is empty), probably no desktop, or the service isn't running inside the desktop session"),
      };
      return this.probed;
    }
    try {
      // 查一个不存在的引用：服务在的话它安静地回空，不在的话立刻报错。
      this.runner(this.binary, ["lookup", "service", "nexuscore", "ref", "__probe__"], null, 3000);
      this.probed = { ok: true, reason: null };
    } catch (error) {
      const status = (error as { status?: number }).status;
      // secret-tool lookup 查不到时退出码 1 且无输出，这恰恰说明服务在。
      const stderr = String((error as { stderr?: unknown }).stderr ?? "");
      this.probed =
        status === 1 && stderr.trim() === ""
          ? { ok: true, reason: null }
          : { ok: false, reason: loc("Secret Service 没应答（钥匙串可能锁着，或桌面环境没提供这个服务）", "Secret Service didn't answer (the keyring may be locked, or the desktop environment doesn't provide this service)") };
    }
    return this.probed;
  }

  info(): CredentialBackendInfo {
    const probe = this.probe();
    return {
      id: this.id,
      label: localized(loc("Linux Secret Service（系统钥匙串）", "Linux Secret Service (system keyring)")),
      available: probe.ok,
      verified_here: this.roundTripOk,
      strength:
        localized(loc("系统钥匙串在管：Key 不落在 NexusCore 的文件里，解锁跟着你的桌面登录走。", "The system keyring holds them: keys don't sit in NexusCore's files, and unlocking follows your desktop sign-in. ")) +
        localized(loc("同一个桌面会话里的其它程序理论上也能问钥匙串要，NexusCore 因此不把 D-Bus 地址传给模型子进程。", "Other programs in the same desktop session could in theory ask the keyring too, which is why NexusCore doesn't pass the D-Bus address to model child processes.")),
      unavailable_reason: localized(probe.reason),
    };
  }

  passphraseState(): "not_needed" {
    return "not_needed";
  }

  private requireBinary(): string {
    const probe = this.probe();
    if (!probe.ok || this.binary === null) {
      throw new HttpError(
        ERROR_CODES.CREDENTIAL_BACKEND_UNAVAILABLE,
        loc("系统钥匙串不可用", "The system keychain isn't available"),
        localized(probe.reason ?? loc("改用口令加密的本地凭据库", "Use the passphrase-encrypted local credential vault instead")),
      );
    }
    return this.binary;
  }

  set(ref: string, secret: string): void {
    const binary = this.requireBinary();
    // 明文走 stdin。label 里只有引用名，用户在钥匙串管理器里能认出是谁的。
    this.runner(
      binary,
      ["store", `--label=NexusCore ${ref}`, "service", "nexuscore", "ref", ref],
      secret,
      10_000,
    );
  }

  get(ref: string): string | null {
    const binary = this.requireBinary();
    let out: string;
    try {
      out = this.runner(binary, ["lookup", "service", "nexuscore", "ref", ref], null, 10_000);
    } catch (error) {
      const status = (error as { status?: number }).status;
      const stderr = String((error as { stderr?: unknown }).stderr ?? "");
      if (status === 1 && stderr.trim() === "") return null;
      throw new HttpError(
        ERROR_CODES.CREDENTIAL_BACKEND_UNAVAILABLE,
        loc("系统钥匙串读取失败", "Failed to read from the system keychain"),
        loc("钥匙串可能已锁定或 D-Bus 会话断开；解锁后重试", "The keyring may be locked or D-Bus disconnected; unlock and retry"),
      );
    }
    if (out === "") return null;
    this.roundTripOk = true;
    // secret-tool 不给值加换行；用户 Key 本身带尾随空白的可能性远小于工具加的，
    // 所以只削一个结尾换行，不 trim。
    return out.endsWith("\n") ? out.slice(0, -1) : out;
  }

  delete(ref: string): void {
    const binary = this.requireBinary();
    try {
      this.runner(binary, ["clear", "service", "nexuscore", "ref", ref], null, 10_000);
    } catch {
      // 本来就没有也算删掉了。
    }
  }
}

/* ------------------------------------------------------------ Windows DPAPI */

/**
 * DPAPI 脚本。熵值是应用级常量、不是秘密——它的作用只是让别的应用随手
 * 解不开，真正的防线是 DPAPI 的 CurrentUser 范围（绑 Windows 登录凭据）。
 * 脚本里没有秘密，所以可以进 argv；秘密和密文都走 stdin/stdout。
 */
export function dpapiScript(mode: "protect" | "unprotect"): string {
  const entropy = "[Text.Encoding]::UTF8.GetBytes('nexuscore-credentials-v1')";
  if (mode === "protect") {
    return [
      "Add-Type -AssemblyName System.Security;",
      "[Console]::InputEncoding = [Text.UTF8Encoding]::new($false);",
      "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false);",
      "$plain = [Console]::In.ReadToEnd();",
      "$bytes = [Text.Encoding]::UTF8.GetBytes($plain);",
      `$sealed = [Security.Cryptography.ProtectedData]::Protect($bytes, ${entropy}, [Security.Cryptography.DataProtectionScope]::CurrentUser);`,
      "[Console]::Out.Write([Convert]::ToBase64String($sealed))",
    ].join(" ");
  }
  return [
    "Add-Type -AssemblyName System.Security;",
    "[Console]::InputEncoding = [Text.UTF8Encoding]::new($false);",
    "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false);",
    "$b64 = [Console]::In.ReadToEnd().Trim();",
    "$sealed = [Convert]::FromBase64String($b64);",
    `$bytes = [Security.Cryptography.ProtectedData]::Unprotect($sealed, ${entropy}, [Security.Cryptography.DataProtectionScope]::CurrentUser);`,
    "[Console]::Out.Write([Text.Encoding]::UTF8.GetString($bytes))",
  ].join(" ");
}

export class DpapiBackend implements SecretBackend {
  readonly id = "windows_dpapi" as const;
  private readonly path: string;
  private readonly runner: CommandRunner;
  private readonly platform: NodeJS.Platform;
  private roundTripOk = false;

  constructor(
    dataDir: string,
    options: { runner?: CommandRunner; platform?: NodeJS.Platform } = {},
  ) {
    this.path = join(dataDir, "credentials", "dpapi.json");
    this.runner = options.runner ?? defaultRunner;
    this.platform = options.platform ?? process.platform;
  }

  info(): CredentialBackendInfo {
    const onWindows = this.platform === "win32";
    return {
      id: this.id,
      label: localized(loc("Windows DPAPI（绑当前用户）", "Windows DPAPI (bound to the current user)")),
      available: onWindows,
      // 本机 Ubuntu 测不了。真机上完成一次存取往返之前，这里就是 false。
      verified_here: this.roundTripOk,
      strength:
        localized(loc("密文绑你的 Windows 登录凭据，拷到别的机器或别的用户下解不开，不用记口令。", "The ciphertext binds to your Windows sign-in credentials, so copying it to another machine or user won't open it, and there's no passphrase to remember. ")) +
        localized(loc("代价是换机时 Key 带不走（本来就该重新签发），而且以你的身份运行的程序都能解——", "The cost is that keys don't travel when you change machines (they should be reissued anyway), and anything running as you can decrypt them — ")) +
        localized(loc("这正是子进程环境白名单和受管目录隔离要挡的事。", "exactly what the child-process environment allowlist and managed-directory isolation exist to stop.")),
      unavailable_reason: onWindows ? null : localized(loc("只有 Windows 上有 DPAPI", "DPAPI exists only on Windows")),
    };
  }

  passphraseState(): "not_needed" {
    return "not_needed";
  }

  private requireWindows(): void {
    if (this.platform !== "win32") {
      throw new HttpError(
        ERROR_CODES.CREDENTIAL_BACKEND_UNAVAILABLE,
        loc("DPAPI 只有 Windows 上有", "DPAPI only exists on Windows"),
        loc("这台机器请用系统钥匙串或口令加密的本地凭据库", "On this machine, use the system keychain or the passphrase-encrypted local vault"),
      );
    }
  }

  private read(): Record<string, string> {
    if (!existsSync(this.path)) return {};
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as { entries?: Record<string, string> };
      return parsed.entries ?? {};
    } catch {
      throw new HttpError(ERROR_CODES.CREDENTIAL_CORRUPT, loc("DPAPI 密文文件损坏了", "The DPAPI ciphertext file is damaged"), loc("重新签发并替换各家的 Key", "Reissue and replace each provider's key"));
    }
  }

  private powershell(mode: "protect" | "unprotect", input: string): string {
    return this.runner(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", dpapiScript(mode)],
      input,
      30_000,
    );
  }

  set(ref: string, secret: string): void {
    this.requireWindows();
    const sealed = this.powershell("protect", secret).trim();
    if (sealed === "") {
      throw new HttpError(ERROR_CODES.CREDENTIAL_BACKEND_UNAVAILABLE, loc("DPAPI 没回密文", "DPAPI didn't return any ciphertext"), loc("PowerShell 可能被策略拦了", "PowerShell may have been blocked by policy"));
    }
    const entries = this.read();
    entries[ref] = sealed;
    writeFileAtomicRestricted(this.path, `${JSON.stringify({ version: 1, entries }, null, 2)}\n`);
  }

  get(ref: string): string | null {
    this.requireWindows();
    const sealed = this.read()[ref];
    if (sealed === undefined) return null;
    let plain: string;
    try {
      plain = this.powershell("unprotect", sealed);
    } catch {
      throw new HttpError(
        ERROR_CODES.CREDENTIAL_CORRUPT,
        loc("DPAPI 解不开这条凭据", "DPAPI can't decrypt this credential"),
        loc("多半是换了机器或 Windows 用户。去对应平台重新签发一把 Key 再替换", "Most likely the machine or Windows user changed. Reissue a key at the provider, then replace it"),
        { ref },
      );
    }
    this.roundTripOk = true;
    return plain;
  }

  delete(ref: string): void {
    this.requireWindows();
    const entries = this.read();
    if (entries[ref] === undefined) return;
    delete entries[ref];
    writeFileAtomicRestricted(this.path, `${JSON.stringify({ version: 1, entries }, null, 2)}\n`);
  }
}
