import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import {
  ERROR_CODES,
  LOGIN_TERMINAL_STATES,
  authMethodsFor,
  type AuthImportPlan,
  type AuthProbeView,
  type ExecutorInstanceView,
  type LoginAttemptState,
  type LoginAttemptView,
} from "@nexuscore/contracts";
import { assembleChildEnv } from "../adapters/child-env.js";
import type { Store } from "../db.js";
import { HttpError } from "../errors.js";
import { redactConfigText } from "../providers/managed-config.js";
import type { ProviderService } from "../providers/service.js";
import { yamlHasProviderApiKey } from "../providers/yaml-lite.js";
import { readFileSync } from "node:fs";

/**
 * A6 认证与登录路径的数据层和机制。
 *
 * 做完的是机制：状态机、带受管 env 拉起官方 login 命令、终端输出捕获
 * （链接和设备码摆出来，OAuth 参数在存档里遮盖）、取消/超时、完成后
 * 自动复探、已有原生配置的逐项导入预览。
 *
 * 没做完的也说清：真账号登录一家都没跑过。没装工具、命令没验过、没账号
 * 都停在 blocked 并写解锁条件，不拿假登录态验收。测试里的「官方 CLI」
 * 是替身脚本，证明的是机制，不是 Codex 真能这么登。
 */

const HOME_ENV: Record<string, string> = {
  codex: "CODEX_HOME",
  "claude-code": "CLAUDE_CONFIG_DIR",
  "cc-haha": "CLAUDE_CONFIG_DIR",
  mcode: "MINIMAX_DATA_DIR",
  dsh: "DSH_HOME",
};

/** 导入时只看这些已知文件，不爬用户真实目录。 */
const IMPORTABLE: Record<string, { relative_path: string; kind: "auth" | "config"; oauth: boolean }[]> = {
  codex: [
    { relative_path: "auth.json", kind: "auth", oauth: true },
    { relative_path: "config.toml", kind: "config", oauth: false },
  ],
  "claude-code": [
    { relative_path: ".credentials.json", kind: "auth", oauth: true },
    { relative_path: "settings.json", kind: "config", oauth: false },
  ],
  "cc-haha": [
    { relative_path: join("cc-haha", "grok-oauth.json"), kind: "auth", oauth: true },
    { relative_path: "settings.json", kind: "config", oauth: false },
  ],
  mcode: [
    { relative_path: "auth.json", kind: "auth", oauth: true },
    { relative_path: "config.yaml", kind: "config", oauth: false },
  ],
  dsh: [{ relative_path: ".credentials.yaml", kind: "auth", oauth: false }],
};

const TRANSITIONS: Record<LoginAttemptState, LoginAttemptState[]> = {
  created: ["launching", "blocked", "cancelled"],
  launching: ["awaiting_user", "verifying", "failed", "cancelled", "timed_out", "blocked"],
  awaiting_user: ["verifying", "failed", "cancelled", "timed_out"],
  verifying: ["succeeded", "failed", "cancelled"],
  succeeded: [],
  failed: [],
  cancelled: [],
  timed_out: [],
  blocked: [],
};

export interface AuthServiceOptions {
  now?: () => string;
  /** 逻辑命令名 → 真命令。默认查 PATH；测试注入替身 CLI。 */
  commandResolver?: (harness: string, argv: string[]) => { command: string; args: string[] } | null;
  env?: NodeJS.ProcessEnv;
}

interface AttemptRow {
  id: string; instance_id: string; harness: string; method_id: string; state: string;
  command_json: string | null; urls_json: string; device_codes_json: string; output_tail: string;
  exit_code: number | null; hint: string | null; manual_command: string | null;
  created_at: string; updated_at: string; finished_at: string | null;
}

function redactOutput(text: string): string {
  return redactConfigText(text)
    .text.replace(/([?&](?:state|code_challenge|code|token|access_token|refresh_token)=)[^&\s"']+/gi, "$1***")
    .slice(-4000);
}

export class AuthService {
  private readonly store: Store;
  private readonly providers: ProviderService;
  private readonly now: () => string;
  private readonly resolver: NonNullable<AuthServiceOptions["commandResolver"]>;
  private readonly env: NodeJS.ProcessEnv;
  private readonly live = new Map<string, { child: ChildProcess; timer: NodeJS.Timeout }>();

  constructor(store: Store, providers: ProviderService, options: AuthServiceOptions = {}) {
    this.store = store;
    this.providers = providers;
    this.now = options.now ?? (() => new Date().toISOString());
    this.env = options.env ?? process.env;
    this.resolver =
      options.commandResolver ??
      ((_harness, argv) => {
        const [name, ...args] = argv;
        for (const dir of (this.env["PATH"] ?? "").split(process.platform === "win32" ? ";" : ":")) {
          if (dir === "") continue;
          for (const ext of process.platform === "win32" ? ["", ".exe", ".cmd"] : [""]) {
            const candidate = join(dir, `${name}${ext}`);
            if (existsSync(candidate)) return { command: candidate, args };
          }
        }
        return null;
      });
    // 服务端重启时还在跑的登录尝试，进程已经没了，别让它永远 awaiting_user。
    this.store.db
      .prepare(
        `UPDATE auth_login_attempts SET state = 'failed', hint = '服务端重启，登录流程中断了，重新点一次',
           finished_at = ?, updated_at = ? WHERE state IN ('created','launching','awaiting_user','verifying')`,
      )
      .run(this.now(), this.now());
  }

  methods(harness: string) {
    return authMethodsFor(harness);
  }

  private instanceEnv(instance: ExecutorInstanceView): { env: NodeJS.ProcessEnv; manual: Record<string, string> } {
    const manual: Record<string, string> = {};
    const homeKey = HOME_ENV[instance.harness];
    if (homeKey !== undefined && instance.home_path !== null) {
      mkdirSync(instance.home_path, { recursive: true, mode: 0o700 });
      manual[homeKey] = instance.home_path;
    }
    return {
      env: assembleChildEnv({ base: this.env, injected: { ...instance.declared_env, ...manual } }),
      manual,
    };
  }

  /** 登录态探测：只判存在。API Key 实例看凭据，订阅看认证文件或便宜的官方探测命令。 */
  async probe(instanceId: string, runCommand = true): Promise<AuthProbeView> {
    const instance = this.providers.getInstance(instanceId);
    const provider = this.providers.getProvider(instance.provider_id);
    const base = { instance_id: instanceId, harness: instance.harness, checked_at: this.now() };
    if (!provider.official) {
      if (provider.auth_type === "none") {
        return { ...base, state: "api_key_set", basis: "credential_ref", detail: "本地/无认证供应商，不需要登录", next_step: null };
      }
      const status = instance.credential ?? provider.credential;
      return status?.set === true
        ? { ...base, state: "api_key_set", basis: "credential_ref", detail: `API Key 已设置（末四位 ${status.last4}）。这只证明钥匙在，上游认不认要真调用才知道。`, next_step: null }
        : { ...base, state: "not_logged_in", basis: "credential_ref", detail: "还没有 API Key", next_step: "在设置里给供应商录入 Key，或从外部文件导入" };
    }

    const methods = authMethodsFor(instance.harness);
    const files = methods.flatMap((method) => method.auth_files);
    if (instance.home_path !== null && files.length > 0) {
      const found = files.find((file) => {
        const path = join(instance.home_path!, file);
        return existsSync(path) && statSync(path).size > 0;
      });
      if (found !== undefined) {
        return { ...base, state: "logged_in", basis: "auth_file", detail: `受管目录里有 ${found}（只判存在，没读内容）。过期与否要真调用或官方探测才知道。`, next_step: null };
      }
      if (instance.harness === "mcode") {
        const yaml = join(instance.home_path, "config.yaml");
        if (existsSync(yaml) && yamlHasProviderApiKey(readFileSync(yaml, "utf8"))) {
          return { ...base, state: "api_key_set", basis: "auth_file", detail: "config.yaml 里有供应商 apiKey 键（只判存在）", next_step: null };
        }
      }
      if (instance.harness !== "cc-haha") {
        return { ...base, state: "not_logged_in", basis: "auth_file", detail: "受管目录里没有登录态", next_step: "点「官方登录」，或导入已有的原生配置" };
      }
    }

    const probeMethod = methods.find((method) => method.probe_argv !== null);
    if (runCommand && probeMethod?.probe_argv) {
      const resolved = this.resolver(instance.harness, probeMethod.probe_argv);
      if (resolved !== null) {
        const { env } = this.instanceEnv(instance);
        const outcome = await this.runCapture(resolved.command, resolved.args, env, probeMethod.probe_timeout_ms);
        const text = `${outcome.stdout}\n${outcome.stderr}`;
        if (/Not logged in|Please sign in|none connected/i.test(text)) {
          return { ...base, state: "not_logged_in", basis: "probe_command", detail: `官方探测（${probeMethod.probe_argv.join(" ")}）说没登录`, next_step: "点「官方登录」" };
        }
        if (outcome.code === 0) {
          return { ...base, state: "logged_in", basis: "probe_command", detail: `官方探测（${probeMethod.probe_argv.join(" ")}）通过`, next_step: null };
        }
        return { ...base, state: "unknown", basis: "probe_command", detail: `官方探测退出码 ${outcome.code}，形态没认出来`, next_step: "看诊断里的原始输出" };
      }
    }
    return {
      ...base,
      state: "unknown",
      basis: "unavailable",
      detail:
        instance.harness === "antigravity"
          ? "agy 的认证文件位置没验过，工具也没装在 PATH 上，没法判"
          : "这家现在没法可靠判定登录态（工具不在 PATH 上，或认证位置没验过）",
      next_step: "装好工具后用官方登录走一遍，状态就有了",
    };
  }

  private runCapture(
    command: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    timeoutMs: number,
  ): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      const child = nodeSpawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
      child.stdout?.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
      child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      child.once("error", () => {
        clearTimeout(timer);
        resolve({ code: null, stdout, stderr });
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });
  }

  /* ------------------------------------------------------------ 登录尝试 */

  startLogin(instanceId: string, methodId: string, timeoutSeconds = 600): LoginAttemptView {
    const instance = this.providers.getInstance(instanceId);
    const method = authMethodsFor(instance.harness).find((item) => item.id === methodId);
    if (method === undefined) {
      throw new HttpError(ERROR_CODES.PROVIDER_INVALID, `${instance.harness} 没有认证方式 ${methodId}`, null);
    }
    const active = this.store.db
      .prepare("SELECT id FROM auth_login_attempts WHERE instance_id = ? AND state IN ('created','launching','awaiting_user','verifying')")
      .get(instanceId) as { id: string } | undefined;
    if (active !== undefined) return this.getAttempt(active.id);

    const id = `login_${randomUUID()}`;
    const now = this.now();
    const { env, manual } = this.instanceEnv(instance);
    const manualCommand =
      method.login_argv === null
        ? null
        : `${Object.entries(manual).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(" ")} ${method.login_argv.join(" ")}`.trim();
    this.store.db
      .prepare(
        `INSERT INTO auth_login_attempts (id, instance_id, harness, method_id, state, manual_command, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'created', ?, ?, ?)`,
      )
      .run(id, instanceId, instance.harness, methodId, manualCommand, now, now);

    if (method.kind !== "official_oauth" || method.login_argv === null) {
      return this.transition(id, "blocked", {
        hint:
          method.kind === "api_key"
            ? "这家走 API Key，在供应商里录入或从外部文件导入，不用拉起登录命令"
            : `这家的官方登录命令还没验过（${method.note}）解锁条件：黑盒确认登录入口后再放行。`,
      });
    }
    const resolved = this.resolver(instance.harness, method.login_argv);
    if (resolved === null) {
      return this.transition(id, "blocked", {
        hint: `PATH 上找不到 ${method.login_argv[0]}。先安装这家工具，或者用导入已有的原生配置。`,
      });
    }

    this.transition(id, "launching", { command: [resolved.command, ...resolved.args] });
    let child: ChildProcess;
    try {
      child = nodeSpawn(resolved.command, resolved.args, {
        env,
        cwd: instance.home_path ?? undefined,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch {
      return this.transition(id, "failed", { hint: "官方登录命令没拉起来，看诊断" });
    }
    this.transition(id, "awaiting_user", { hint: "官方流程已经拉起。链接和设备码出现在这里，浏览器里完成登录后这里会自动复探。" });

    let output = "";
    const onData = (chunk: Buffer): void => {
      output = (output + chunk.toString()).slice(-16000);
      const urls = [...new Set(output.match(/https?:\/\/[^\s"'<>]+/g) ?? [])];
      const codes = [...new Set([...output.matchAll(/\b(?:code|代码)[:：]?\s*([A-Z0-9]{4}(?:-[A-Z0-9]{4}){1,3})\b/gi)].map((m) => m[1]!))];
      this.store.db
        .prepare("UPDATE auth_login_attempts SET urls_json = ?, device_codes_json = ?, output_tail = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(urls), JSON.stringify(codes), redactOutput(output), this.now(), id);
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      this.finish(id, "timed_out", null, "登录流程超时了。官方流程通常几分钟内完成，重新点一次。");
    }, timeoutSeconds * 1000);
    this.live.set(id, { child, timer });
    child.once("error", () => this.finish(id, "failed", null, "官方登录进程出错，看诊断里的输出"));
    child.once("exit", (code) => {
      void this.verify(id, instanceId, code);
    });
    return this.getAttempt(id);
  }

  private async verify(id: string, instanceId: string, code: number | null): Promise<void> {
    const row = this.attemptRow(id);
    if (row === undefined || LOGIN_TERMINAL_STATES.includes(row.state as LoginAttemptState)) return;
    this.transition(id, "verifying", { exit_code: code });
    const probe = await this.probe(instanceId);
    if (probe.state === "logged_in" || probe.state === "api_key_set") {
      this.finish(id, "succeeded", code, "登录态已确认，卡片会刷新成已配置。");
    } else {
      this.finish(
        id,
        "failed",
        code,
        code === 0
          ? "官方流程退出了，但没看到登录态。可能是在浏览器里取消了，或者这家的认证位置和我们以为的不同——看输出，别当成登上了。"
          : "官方登录没完成。输出在下面，常见原因是取消、超时或账号问题。",
      );
    }
  }

  cancelLogin(id: string): LoginAttemptView {
    const row = this.attemptRow(id);
    if (row === undefined) throw new HttpError(ERROR_CODES.AUTH_LOGIN_NOT_FOUND, `登录尝试不存在：${id}`, null);
    if (LOGIN_TERMINAL_STATES.includes(row.state as LoginAttemptState)) return this.getAttempt(id);
    const live = this.live.get(id);
    if (live !== undefined) {
      clearTimeout(live.timer);
      live.child.kill("SIGKILL");
      this.live.delete(id);
    }
    return this.finish(id, "cancelled", null, "已取消，状态干净，可以重新开始。");
  }

  getAttempt(id: string): LoginAttemptView {
    const row = this.attemptRow(id);
    if (row === undefined) throw new HttpError(ERROR_CODES.AUTH_LOGIN_NOT_FOUND, `登录尝试不存在：${id}`, null);
    return {
      id: row.id,
      instance_id: row.instance_id,
      harness: row.harness,
      method_id: row.method_id,
      state: row.state as LoginAttemptState,
      command: row.command_json === null ? null : (JSON.parse(row.command_json) as string[]),
      urls: JSON.parse(row.urls_json) as string[],
      device_codes: JSON.parse(row.device_codes_json) as string[],
      output_tail: row.output_tail,
      exit_code: row.exit_code,
      hint: row.hint,
      manual_command: row.manual_command,
      created_at: row.created_at,
      updated_at: row.updated_at,
      finished_at: row.finished_at,
    };
  }

  listAttempts(instanceId: string): LoginAttemptView[] {
    const rows = this.store.db
      .prepare("SELECT id FROM auth_login_attempts WHERE instance_id = ? ORDER BY created_at DESC LIMIT 20")
      .all(instanceId) as unknown as { id: string }[];
    return rows.map((row) => this.getAttempt(row.id));
  }

  private attemptRow(id: string): AttemptRow | undefined {
    return this.store.db.prepare("SELECT * FROM auth_login_attempts WHERE id = ?").get(id) as AttemptRow | undefined;
  }

  private transition(
    id: string,
    state: LoginAttemptState,
    patch: { hint?: string; command?: string[]; exit_code?: number | null } = {},
  ): LoginAttemptView {
    const row = this.attemptRow(id)!;
    const from = row.state as LoginAttemptState;
    if (from !== state && !TRANSITIONS[from].includes(state)) {
      // 状态机不许乱跳。走到这里是我们的 bug，宁可抛也别写出假状态。
      throw new Error(`登录状态机非法迁移 ${from} -> ${state}`);
    }
    this.store.db
      .prepare(
        `UPDATE auth_login_attempts SET state = ?, hint = COALESCE(?, hint),
           command_json = COALESCE(?, command_json), exit_code = COALESCE(?, exit_code), updated_at = ?
         WHERE id = ?`,
      )
      .run(state, patch.hint ?? null, patch.command ? JSON.stringify(patch.command) : null, patch.exit_code ?? null, this.now(), id);
    return this.getAttempt(id);
  }

  private finish(id: string, state: LoginAttemptState, code: number | null, hint: string): LoginAttemptView {
    const live = this.live.get(id);
    if (live !== undefined) {
      clearTimeout(live.timer);
      this.live.delete(id);
    }
    const row = this.attemptRow(id);
    if (row === undefined || LOGIN_TERMINAL_STATES.includes(row.state as LoginAttemptState)) {
      return this.getAttempt(id);
    }
    this.transition(id, state, { hint, exit_code: code });
    // 链接和设备码是短命敏感物，流程结束就清掉，只留遮盖过的输出。
    this.store.db
      .prepare("UPDATE auth_login_attempts SET urls_json = '[]', device_codes_json = '[]', finished_at = ? WHERE id = ?")
      .run(this.now(), id);
    return this.getAttempt(id);
  }

  /* ------------------------------------------------------ 已有原生配置导入 */

  planImport(instanceId: string, sourcePath: string): AuthImportPlan {
    const instance = this.providers.getInstance(instanceId);
    if (instance.home_path === null) {
      throw new HttpError(ERROR_CODES.AUTH_IMPORT_INVALID, "这个实例没有受管 home，没地方导入", "Hermes 的依赖绑在安装 home，AG 的隔离没验过");
    }
    if (!isAbsolute(sourcePath)) throw new HttpError(ERROR_CODES.AUTH_IMPORT_INVALID, "源目录要给绝对路径", null);
    const known = IMPORTABLE[instance.harness] ?? [];
    if (known.length === 0) {
      throw new HttpError(ERROR_CODES.AUTH_IMPORT_INVALID, `${instance.harness} 的原生文件位置没验过，不爬你的目录猜`, null);
    }
    const files = known.flatMap((item) => {
      const path = join(sourcePath, item.relative_path);
      if (!existsSync(path)) return [];
      const stat = statSync(path);
      if (!stat.isFile()) return [];
      return [
        {
          relative_path: item.relative_path,
          kind: item.kind,
          bytes: stat.size,
          modified_at: stat.mtime.toISOString(),
          contains_oauth_refresh: item.oauth,
          conflicts_with_existing: existsSync(join(instance.home_path!, item.relative_path)),
        },
      ];
    });
    const warnings = [
      "只搬你勾选的文件，内容不读、不进日志。原目录不会被改动。",
      ...(files.some((file) => file.contains_oauth_refresh)
        ? ["里面有官方认证文件，含 OAuth 刷新令牌。它不会进备份，换机要重新登录；两个实例共用同一份登录态时，刷新可能互相打架。"]
        : []),
      ...(instance.harness === "mcode"
        ? ["mcode 的 config.yaml 可能含你自己写的 apiKey。导入后它会成为受管配置的漂移来源，设置里三选一处理。"]
        : []),
    ];
    const id = `import_${randomUUID()}`;
    const now = this.now();
    const expires = new Date(Date.parse(now) + 15 * 60_000).toISOString();
    this.store.db
      .prepare(
        `INSERT INTO auth_import_plans (id, instance_id, source_path, files_json, warnings_json, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, instanceId, sourcePath, JSON.stringify(files), JSON.stringify(warnings), now, expires);
    return { id, instance_id: instanceId, source_path: sourcePath, files, warnings, created_at: now, expires_at: expires };
  }

  async confirmImport(
    planId: string,
    relativePaths: string[],
    overwrite = false,
  ): Promise<{ imported: string[]; skipped: string[]; probe: AuthProbeView }> {
    const row = this.store.db.prepare("SELECT * FROM auth_import_plans WHERE id = ?").get(planId) as
      | { id: string; instance_id: string; source_path: string; files_json: string; expires_at: string; consumed_at: string | null }
      | undefined;
    if (row === undefined) throw new HttpError(ERROR_CODES.AUTH_IMPORT_INVALID, "导入计划不存在", "重新预览一次");
    if (row.consumed_at !== null) throw new HttpError(ERROR_CODES.AUTH_IMPORT_INVALID, "这份计划已经用过了", "重新预览");
    if (Date.parse(row.expires_at) < Date.parse(this.now())) {
      throw new HttpError(ERROR_CODES.AUTH_IMPORT_INVALID, "导入预览过期了", "重新预览，确认文件没变");
    }
    const instance = this.providers.getInstance(row.instance_id);
    const planned = JSON.parse(row.files_json) as AuthImportPlan["files"];
    const allowed = new Map(planned.map((file) => [file.relative_path, file]));
    const imported: string[] = [];
    const skipped: string[] = [];
    // 先全部校验再动手：取消或出错不留半截。
    for (const relative of relativePaths) {
      const file = allowed.get(relative);
      if (file === undefined) {
        throw new HttpError(ERROR_CODES.AUTH_IMPORT_INVALID, `${relative} 不在这份预览里`, "只能搬预览列出来的文件");
      }
      const source = join(row.source_path, relative);
      if (!existsSync(source) || statSync(source).size !== file.bytes) {
        throw new HttpError(ERROR_CODES.AUTH_IMPORT_INVALID, `${relative} 在预览之后变了`, "重新预览再确认");
      }
      if (file.conflicts_with_existing && !overwrite) skipped.push(relative);
    }
    for (const relative of relativePaths) {
      if (skipped.includes(relative)) continue;
      const target = join(instance.home_path!, relative);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      copyFileSync(join(row.source_path, relative), target);
      try {
        chmodSync(target, 0o600);
      } catch {
        // Windows
      }
      imported.push(relative);
    }
    this.store.db.prepare("UPDATE auth_import_plans SET consumed_at = ? WHERE id = ?").run(this.now(), planId);
    return { imported, skipped, probe: await this.probe(row.instance_id, false) };
  }
}
