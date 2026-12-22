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
import { killTree, launchSpecFor, markRealChild, type ChildLike } from "../adapters/common/process.js";
import type { Store } from "../db.js";
import { HttpError } from "../errors.js";
import { redactConfigText } from "../providers/managed-config.js";
import type { ProviderService } from "../providers/service.js";
import { yamlHasProviderApiKey } from "../providers/yaml-lite.js";
import { readFileSync } from "node:fs";
import { loc } from "@nexuscore/contracts";
import { currentLocale, localized } from "../locale.js";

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
  hermes: "HERMES_HOME",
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
  /** 适配器探测到的真入口（槽位等不在 PATH 上的）。优先于 PATH 扫描。 */
  detectedExecutable?: (harness: string) => { command: string; prefix: string[] } | null;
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
      ((harness, argv) => {
        const [name, ...args] = argv;
        const detected = options.detectedExecutable?.(harness);
        if (detected) return { command: detected.command, args: [...detected.prefix, ...args] };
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
    // 同时清空短命敏感物（OAuth 链接与设备码），与 finish() 终态口径一致。
    this.store.db
      .prepare(
        `UPDATE auth_login_attempts SET state = 'failed', hint = '服务端重启，登录流程中断了，重新点一次',
           urls_json = '[]', device_codes_json = '[]',
           finished_at = ?, updated_at = ? WHERE state IN ('created','launching','awaiting_user','verifying')`,
      )
      .run(this.now(), this.now());
  }

  methods(harness: string) {
    return authMethodsFor(harness, currentLocale());
  }

  private instanceEnv(instance: ExecutorInstanceView): { env: NodeJS.ProcessEnv; manual: Record<string, string> } {
    const manual: Record<string, string> = {};
    const homeKey = HOME_ENV[instance.harness];
    if (homeKey !== undefined && instance.home_path !== null) {
      mkdirSync(instance.home_path, { recursive: true, mode: 0o700 });
      manual[homeKey] = instance.home_path;
    }
    if (instance.harness === "antigravity" && instance.home_path !== null) {
      // agy 认 HOME（Linux 实测）；Windows 给 USERPROFILE，没真机验过。
      mkdirSync(instance.home_path, { recursive: true, mode: 0o700 });
      manual["HOME"] = instance.home_path;
      if (process.platform === "win32") manual["USERPROFILE"] = instance.home_path;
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
        return { ...base, state: "api_key_set", basis: "credential_ref", detail: localized(loc("本地/无认证供应商，不需要登录", "A local / no-authentication provider; no sign-in needed")), next_step: null };
      }
      const status = instance.credential ?? provider.credential;
      return status?.set === true
        ? { ...base, state: "api_key_set", basis: "credential_ref", detail: localized(loc(`API Key 已设置（末四位 ${status.last4}）。这只证明钥匙在，上游认不认要真调用才知道。`, `The API key is set (last four ${status.last4}). That proves only that the key exists; whether the upstream accepts it takes a real call.`)), next_step: null }
        : { ...base, state: "not_logged_in", basis: "credential_ref", detail: localized(loc("还没有 API Key", "There's no API key yet")), next_step: localized(loc("在设置里给供应商录入 Key，或从外部文件导入", "Enter a key for the provider in Settings, or import one from an external file")) };
    }

    const methods = authMethodsFor(instance.harness, currentLocale());
    let authFileMissing = false;
    const files = methods.flatMap((method) => method.auth_files);
    if (instance.home_path !== null && files.length > 0) {
      const found = files.find((file) => {
        const path = join(instance.home_path!, file);
        const st = statSync(path, { throwIfNoEntry: false });
        return st !== undefined && st.size > 0;
      });
      if (found !== undefined) {
        return { ...base, state: "logged_in", basis: "auth_file", detail: localized(loc(`受管目录里有 ${found}（只判存在，没读内容）。过期与否要真调用或官方探测才知道。`, `The managed directory holds ${found} (existence only; contents weren't read). Whether it's expired takes a real call or an official probe.`)), next_step: null };
      }
      if (instance.harness === "mcode") {
        const yaml = join(instance.home_path, "config.yaml");
        if (existsSync(yaml) && yamlHasProviderApiKey(readFileSync(yaml, "utf8"))) {
          return { ...base, state: "api_key_set", basis: "auth_file", detail: localized(loc("config.yaml 里有供应商 apiKey 键（只判存在）", "config.yaml holds a provider apiKey key (existence only)")), next_step: null };
        }
      }
      if (instance.harness !== "cc-haha") {
        // 有官方探测命令的家（Claude auth status / codex login status）
        // 别在文件缺失这一步就定性：登录态可能在系统钥匙串里，文件
        // 判存在看不见。先跑探测，探测跑不成再回这个结论。
        if (!methods.some((m) => m.probe_argv !== null)) {
          return { ...base, state: "not_logged_in", basis: "auth_file", detail: localized(loc("受管目录里没有登录态", "There's no sign-in state in the managed directory")), next_step: localized(loc("点「官方登录」，或导入已有的原生配置", "Use “official sign-in”, or import an existing native configuration")) };
        }
        authFileMissing = true;
      }
    }

    const probeMethod = methods.find((method) => method.probe_argv !== null);
    if (runCommand && probeMethod?.probe_argv) {
      const resolved = this.resolver(instance.harness, probeMethod.probe_argv);
      if (resolved !== null) {
        const { env } = this.instanceEnv(instance);
        const outcome = await this.runCapture(resolved.command, resolved.args, env, probeMethod.probe_timeout_ms);
        const text = `${outcome.stdout}\n${outcome.stderr}`;
        // Claude auth status 是 JSON：loggedIn 说了算，别拿退出码猜
        // （未登录退出 1，但别的失败也退出 1）。
        const loggedIn = text.match(/"loggedIn"\s*:\s*(true|false)/)?.[1];
        if (loggedIn === "true") {
          return { ...base, state: "logged_in", basis: "probe_command", detail: localized(loc(`官方探测（${probeMethod.probe_argv.join(" ")}）确认已登录`, `The official probe (${probeMethod.probe_argv.join(" ")}) confirms a sign-in`)), next_step: null };
        }
        if (loggedIn === "false" || /Not logged in|Please sign in|none connected|not signed in|Sign in to /i.test(text)) {
          return { ...base, state: "not_logged_in", basis: "probe_command", detail: localized(loc(`官方探测（${probeMethod.probe_argv.join(" ")}）说没登录`, `The official probe (${probeMethod.probe_argv.join(" ")}) says not signed in`)), next_step: localized(loc("点「官方登录」", "Use “official sign-in”")) };
        }
        // 认证文件缺失时，探测退出 0 但输出认不出不算已登录：
        // 浏览器里取消的官方流程也会退出 0（A6 回归抓到的）。
        if (outcome.code === 0 && authFileMissing && !/logged in|signed in|authenticated/i.test(text)) {
          return { ...base, state: "unknown", basis: "probe_command", detail: localized(loc("受管目录里没有登录态，官方探测退出 0 但输出没认出来，不敢报已登录", "No sign-in state in the managed directory, and the official probe exited 0 with output we don't recognize, so we won't claim a sign-in")), next_step: localized(loc("点「官方登录」走一遍", "Run “official sign-in” once")) };
        }
        if (outcome.code === 0) {
          return { ...base, state: "logged_in", basis: "probe_command", detail: localized(loc(`官方探测（${probeMethod.probe_argv.join(" ")}）通过`, `The official probe (${probeMethod.probe_argv.join(" ")}) passed`)), next_step: null };
        }
        return { ...base, state: "unknown", basis: "probe_command", detail: localized(loc(`官方探测退出码 ${outcome.code}，形态没认出来`, `The official probe exited ${outcome.code}, and the shape wasn't recognized`)), next_step: localized(loc("看诊断里的原始输出", "Look at the raw output in diagnostics")) };
      }
    }
    if (authFileMissing) {
      return { ...base, state: "not_logged_in", basis: "auth_file", detail: localized(loc("受管目录里没有登录态，官方探测也没跑成（工具没探测到或不许跑命令）", "No sign-in state in the managed directory, and the official probe couldn't run either (tool not detected, or commands aren't allowed here)")), next_step: localized(loc("点「官方登录」，或导入已有的原生配置", "Use “official sign-in”, or import an existing native configuration")) };
    }
    return {
      ...base,
      state: "unknown",
      basis: "unavailable",
      detail:
        instance.harness === "antigravity"
          ? localized(loc("agy 的认证文件位置没验过，工具也没装在 PATH 上，没法判", "agy's auth file location isn't verified and the tool isn't on PATH either, so there's no way to judge"))
          : localized(loc("这家现在没法可靠判定登录态（工具不在 PATH 上，或认证位置没验过）", "There's no reliable way to judge this executor's sign-in state right now (the tool isn't on PATH, or the auth location isn't verified)")),
      next_step: localized(loc("装好工具后用官方登录走一遍，状态就有了", "Install the tool and run the official sign-in once; the state will exist after that")),
    };
  }

  private runCapture(
    command: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    timeoutMs: number,
  ): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      // 和登录拉起同一套入口形态：探测到的入口在 Windows 上多半是
      // .cmd 垫片，直接 spawn 起不来，官方探测就会永远报「没跑成」。
      // 整树杀同理——只杀垫片的话真进程还活着、还握着管道
      // （验收命令那边同款，见 teams/acceptance.ts）。
      const spec = launchSpecFor({
        exe: command, args, platform: process.platform,
        options: { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
      });
      const child = nodeSpawn(spec.command, spec.args, spec.options);
      markRealChild(child);
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        killTree(child as unknown as ChildLike, process.platform);
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, timeoutMs);
      child.stdout?.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
      child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      child.once("error", () => {
        clearTimeout(timer);
        resolve({ code: null, stdout, stderr });
      });
      // 等 close 不等 exit：exit 只说进程没了，管道里的数据可能还没
      // 递到手上（Windows 并发负载下真撞到过）。拿 exit 收口，官方
      // 探测的输出会凭空少一截，「没登录」就认不出来了。超时那边
      // 整树杀加掐管道，close 一样会来，不会挂住。
      child.once("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });
  }

  /* ------------------------------------------------------------ 登录尝试 */

  startLogin(instanceId: string, methodId: string, timeoutSeconds = 600): LoginAttemptView {
    const instance = this.providers.getInstance(instanceId);
    const method = authMethodsFor(instance.harness, currentLocale()).find((item) => item.id === methodId);
    if (method === undefined) {
      throw new HttpError(ERROR_CODES.PROVIDER_INVALID, loc(`${instance.harness} 没有认证方式 ${methodId}`, `${instance.harness} has no authentication method ${methodId}`), null);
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
            ? localized(loc("这家走 API Key，在供应商里录入或从外部文件导入，不用拉起登录命令", "This executor uses an API key. Enter it under the provider or import it from an external file; no sign-in command needs launching"))
            : localized(loc(`这家的官方登录命令还没验过（${method.note}）解锁条件：黑盒确认登录入口后再放行。`, `This executor's official sign-in command isn't verified yet (${method.note}). Unlock condition: confirm the sign-in entry point as a black box, then allow it.`)),
      });
    }
    const resolved = this.resolver(instance.harness, method.login_argv);
    if (resolved === null) {
      return this.transition(id, "blocked", {
        hint: localized(loc(`找不到 ${method.login_argv[0]}（槽位、手选路径、PATH 和官方默认位置都没有）。先在安装中心装好这家工具，或者导入已有的原生配置。`, `${method.login_argv[0]} wasn't found in a slot, a hand-picked path, on PATH, or in the official default locations. Install this tool in the install center first, or import an existing native configuration.`)),
      });
    }

    this.transition(id, "launching", { command: [resolved.command, ...resolved.args] });
    let child: ChildProcess;
    try {
      // .cmd shim 直接 spawn 在 Windows 上起不来，和适配器共用入口形态；
      // launchSpecFor 内部已经带 detached（POSIX 独立进程组）。
      // 登记成真子进程，取消/超时时 killTree 才敢整树杀。
      const spec = launchSpecFor({
        exe: resolved.command, args: resolved.args, platform: process.platform,
        options: { env, cwd: instance.home_path ?? undefined, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
      });
      child = nodeSpawn(spec.command, spec.args, spec.options);
      markRealChild(child);
    } catch {
      return this.transition(id, "failed", { hint: localized(loc("官方登录命令没拉起来，看诊断", "The official sign-in command didn't launch; check diagnostics")) });
    }
    this.transition(id, "awaiting_user", { hint: localized(loc("官方流程已经拉起。链接和设备码出现在这里，浏览器里完成登录后这里会自动复探。", "The official flow is running. The link and device code appear here, and once you finish signing in in the browser this re-probes automatically.")) });

    let output = "";
    const onData = (chunk: Buffer): void => {
      // 终态之后迟到的数据一律不收：取消/超时已经清掉了短命链接和
      // 设备码，迟到的一块管道数据不能把它们回填进库里。
      const row = this.attemptRow(id);
      if (row === undefined || LOGIN_TERMINAL_STATES.includes(row.state as LoginAttemptState)) return;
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
      killTree(child as unknown as ChildLike, process.platform);
      this.finish(id, "timed_out", null, localized(loc("登录流程超时了。官方流程通常几分钟内完成，重新点一次。", "The sign-in flow timed out. Official flows usually finish within a few minutes; try once more.")));
    }, timeoutSeconds * 1000);
    this.live.set(id, { child, timer });
    child.once("error", () => this.finish(id, "failed", null, localized(loc("官方登录进程出错，看诊断里的输出", "The official sign-in process errored; check the output in diagnostics"))));
    // 同 runCapture：等 close。exit 时复探加收口的话，管道里还没递到
    // 的输出要么丢（output_tail 是空的），要么在收口之后才到、把刚
    // 清掉的 OAuth 链接回填回去。Windows CI 并发下 a6 八轮红四轮，
    // 这是代码里唯一对得上那个形态的竞态（测试的 5 秒期限同轮放宽，
    // 两个改动没分开验，见 docs/CI.md）。
    child.once("close", (code) => {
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
      this.finish(id, "succeeded", code, localized(loc("登录态已确认，卡片会刷新成已配置。", "Sign-in state confirmed. The card will refresh to configured.")));
    } else {
      this.finish(
        id,
        "failed",
        code,
        code === 0
          ? localized(loc("官方流程退出了，但没看到登录态。可能是在浏览器里取消了，或者这家的认证位置和我们以为的不同——看输出，别当成登上了。", "The official flow exited, but no sign-in state showed up. You may have cancelled in the browser, or this executor's auth location differs from what we think — look at the output rather than treating it as signed in."))
          : localized(loc("官方登录没完成。输出在下面，常见原因是取消、超时或账号问题。", "The official sign-in didn't complete. The output is below; the usual causes are cancellation, timeout, or an account problem.")),
      );
    }
  }

  cancelLogin(id: string): LoginAttemptView {
    const row = this.attemptRow(id);
    if (row === undefined) throw new HttpError(ERROR_CODES.AUTH_LOGIN_NOT_FOUND, loc(`登录尝试不存在：${id}`, `That login attempt doesn't exist: ${id}`), null);
    if (LOGIN_TERMINAL_STATES.includes(row.state as LoginAttemptState)) return this.getAttempt(id);
    const live = this.live.get(id);
    if (live !== undefined) {
      clearTimeout(live.timer);
      killTree(live.child as unknown as ChildLike, process.platform);
      this.live.delete(id);
    }
    return this.finish(id, "cancelled", null, localized(loc("已取消，状态干净，可以重新开始。", "Cancelled, with clean state. You can start over.")));
  }

  getAttempt(id: string): LoginAttemptView {
    const row = this.attemptRow(id);
    if (row === undefined) throw new HttpError(ERROR_CODES.AUTH_LOGIN_NOT_FOUND, loc(`登录尝试不存在：${id}`, `That login attempt doesn't exist: ${id}`), null);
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
      throw new Error(localized(loc(`登录状态机非法迁移 ${from} -> ${state}`, `Illegal sign-in state machine transition ${from} -> ${state}`)));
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
      throw new HttpError(ERROR_CODES.AUTH_IMPORT_INVALID, loc("这个实例没有受管 home，没地方导入", "This instance has no managed home, so there's nowhere to import into"), loc("Hermes 的依赖绑在安装 home，AG 的隔离没验过", "Hermes dependencies are tied to its install home, and Antigravity isolation hasn't been verified"));
    }
    if (!isAbsolute(sourcePath)) throw new HttpError(ERROR_CODES.AUTH_IMPORT_INVALID, loc("源目录要给绝对路径", "The source directory needs an absolute path"), null);
    const known = IMPORTABLE[instance.harness] ?? [];
    if (known.length === 0) {
      throw new HttpError(ERROR_CODES.AUTH_IMPORT_INVALID, loc(`${instance.harness} 的原生文件位置没验过，不爬你的目录猜`, `${instance.harness}'s native file locations haven't been verified, and NexusCore won't crawl your directories guessing`), null);
    }
    const files = known.flatMap((item) => {
      const path = join(sourcePath, item.relative_path);
      const stat = statSync(path, { throwIfNoEntry: false });
      if (stat === undefined || !stat.isFile()) return [];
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
      localized(loc("只搬你勾选的文件，内容不读、不进日志。原目录不会被改动。", "Only the files you tick get moved; contents aren't read and don't enter logs. The original directory won't be changed.")),
      ...(files.some((file) => file.contains_oauth_refresh)
        ? [localized(loc("里面有官方认证文件，含 OAuth 刷新令牌。它不会进备份，换机要重新登录；两个实例共用同一份登录态时，刷新可能互相打架。", "This includes official auth files holding OAuth refresh tokens. They won't enter backups, and a new machine means signing in again; when two instances share one sign-in state, refreshes can fight each other."))]
        : []),
      ...(instance.harness === "mcode"
        ? [localized(loc("mcode 的 config.yaml 可能含你自己写的 apiKey。导入后它会成为受管配置的漂移来源，设置里三选一处理。", "mcode's config.yaml may hold an apiKey you wrote yourself. After importing it becomes a drift source for the managed configuration, handled by the three-way choice in Settings."))]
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
    if (row === undefined) throw new HttpError(ERROR_CODES.AUTH_IMPORT_INVALID, loc("导入计划不存在", "That import plan doesn't exist"), loc("重新预览一次", "Preview again"));
    if (row.consumed_at !== null) throw new HttpError(ERROR_CODES.AUTH_IMPORT_INVALID, loc("这份计划已经用过了", "This plan has already been used"), loc("重新预览", "Preview it again"));
    if (Date.parse(row.expires_at) < Date.parse(this.now())) {
      throw new HttpError(ERROR_CODES.AUTH_IMPORT_INVALID, loc("导入预览过期了", "The import preview has expired"), loc("重新预览，确认文件没变", "Preview again and confirm the files haven't changed"));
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
        throw new HttpError(ERROR_CODES.AUTH_IMPORT_INVALID, loc(`${relative} 不在这份预览里`, `${relative} isn't in this preview`), loc("只能搬预览列出来的文件", "Only files the preview listed can move"));
      }
      const source = join(row.source_path, relative);
      const sourceStat = statSync(source, { throwIfNoEntry: false });
      if (sourceStat === undefined || sourceStat.size !== file.bytes) {
        throw new HttpError(ERROR_CODES.AUTH_IMPORT_INVALID, loc(`${relative} 在预览之后变了`, `${relative} changed after the preview`), loc("重新预览再确认", "Preview again before confirming"));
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
