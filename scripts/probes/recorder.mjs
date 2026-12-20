// A2 脱敏协议录制器（零依赖，Node >= 20）。
//
// 目的：以受管方式拉起任意一家 harness CLI，完整记录 argv、env 键名、
// stdin、stdout/stderr、退出码与时序，产出可入库的脱敏证据 JSON。
//
// 脱敏契约（失败即拒绝产出，绝不「尽量抹」）：
//   1. 调用方显式登记的秘密值（secrets）逐字抹除；
//   2. 常见凭据形态（sk-、Bearer、JWT、ghp_、AIza、URL 内嵌口令、
//      key=value / "key": "value" 形式的敏感键）按模式抹除；
//   3. 已知路径根按 pathMap 换成占位符，其余 /home/<u>、/Users/<u>、
//      C:\Users\<u> 里的用户名一律抹除；
//   4. UUID 按首次出现顺序换成稳定的 <uuid-n>（夹具可比对，又不留真实
//      会话 id）；邮箱抹除；ANSI 转义保留为可见的 \u001b（JSON 里自然转义）。
// 抹完之后再跑一遍残留扫描（assertClean）：任何一类模式仍命中、或显式
// 秘密仍存在，直接抛 RedactionError，调用方拿不到证据文件。
//
// 注意：stdout/stderr 记录的是「脱敏后的完整文本 + 原始字节数 + chunk
// 时序（只有时刻与字节数，没有 chunk 内容）」。不按 chunk 存内容，是因为
// 秘密可能被 chunk 边界切开，逐 chunk 脱敏会漏。
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";

export class RedactionError extends Error {}

// 模式表：[名称, 正则, 替换]。替换可以是字符串或函数。
// assertClean 用同一张表复查，所以每条模式在替换后不得再命中自己。
const SECRET_PATTERNS = [
  // A8：NexusCore 自家凭据（nxs_ 长效会话凭据、nxt_ 轮次 capability）
  ["nexuscore-credential", /\bnx[st]_[0-9a-fA-F]{16,}\b/g, "<redacted:nexuscore-credential>"],
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "<redacted:private-key>"],
  ["bearer", /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer <redacted:token>"],
  ["sk-key", /\bsk-(?:ant-|proj-|live-)?[A-Za-z0-9_-]{8,}/g, "<redacted:sk-key>"],
  ["github-token", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b|\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, "<redacted:github-token>"],
  ["google-api-key", /\bAIza[0-9A-Za-z_-]{20,}\b/g, "<redacted:google-api-key>"],
  ["slack-token", /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "<redacted:slack-token>"],
  ["aws-key-id", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "<redacted:aws-key-id>"],
  ["jwt", /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, "<redacted:jwt>"],
  ["url-credentials", /([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1<redacted>@"],
  // "api_key": "xxx" / 'accessToken': 'xxx' / apiKey=xxx / ANTHROPIC_API_KEY=xxx
  [
    "sensitive-kv",
    /(["']?(?:[A-Za-z0-9_-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret|password|passwd|credentials|private[_-]?key|session[_-]?token|id[_-]?token)[A-Za-z0-9_-]*)["']?\s*[:=]\s*)("(?!<redacted)(?!(?:none|missing|undefined|null|env|oauth|file|default|present|disabled|enabled|apiKeyHelper|claude\.ai)")[^"\n]{4,}"|'(?!<redacted)[^'\n]{4,}'|(?!<redacted)(?!(?:missing|undefined|null|none|true|false|required|invalid|empty|unset|present|disabled|enabled)\b)[^\s,;}"']{4,})/gi,
    (m, head, val) => (val.startsWith('"') ? `${head}"<redacted>"` : val.startsWith("'") ? `${head}'<redacted>'` : `${head}<redacted>`),
  ],
  // OAuth 登录链接里的临时材料：code_challenge / state / code 本身
  ["oauth-param", /([?&](?:code_challenge|code_verifier|state|code|nonce)=)(?!<redacted>)[^&\s"']+/g, "$1<redacted>"],
  ["email", /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "<redacted:email>"],
];

// 残留扫描只查「凭据类」；邮箱/UUID 已在脱敏阶段处理，复查邮箱会误伤
// <redacted:email> 之外的正常文本吗？不会，但为了让报错信息更准，仍全查。
function homePathPatterns() {
  return [
    ["posix-home", /\/(?:home|Users)\/([^/\s:"']+)/g, (m, u) => m.replace(u, "<user>")],
    ["windows-home", /([A-Za-z]:\\Users\\)([^\\/\s:"']+)/g, (m, pre) => `${pre}<user>`],
    ["windows-home-fwd", /([A-Za-z]:\/Users\/)([^/\s:"']+)/g, (m, pre) => `${pre}<user>`],
  ];
}

export function createRedactor({ secrets = [], pathMap = [] } = {}) {
  const uuidMap = new Map();
  // 长路径先换，避免短根先吃掉前缀。
  const paths = [...pathMap].sort((a, b) => b[0].length - a[0].length);
  const explicit = secrets.filter((s) => typeof s === "string" && s.length >= 4);

  function redact(text) {
    if (text === null || text === undefined) return text;
    let out = String(text);
    for (const secret of explicit) out = out.split(secret).join("<redacted:explicit-secret>");
    for (const [root, placeholder] of paths) {
      if (!root) continue;
      out = out.split(root).join(placeholder);
      // JSON 转义过的 Windows 路径（反斜杠翻倍）也换。
      const doubled = root.replaceAll("\\", "\\\\");
      if (doubled !== root) out = out.split(doubled).join(placeholder);
    }
    for (const [, re, rep] of SECRET_PATTERNS) out = out.replace(re, rep);
    for (const [, re, rep] of homePathPatterns()) out = out.replace(re, rep);
    out = out.replace(
      /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g,
      (m) => {
        const key = m.toLowerCase();
        if (!uuidMap.has(key)) uuidMap.set(key, `<uuid-${uuidMap.size + 1}>`);
        return uuidMap.get(key);
      },
    );
    return out;
  }

  function assertClean(text, where = "output") {
    if (text === null || text === undefined) return;
    const s = String(text);
    for (const secret of explicit) {
      if (s.includes(secret)) throw new RedactionError(`${where}: 显式登记的秘密在脱敏后仍然存在，拒绝产出证据`);
    }
    for (const [name, re] of SECRET_PATTERNS) {
      re.lastIndex = 0;
      const m = re.exec(s);
      if (m) throw new RedactionError(`${where}: 残留扫描命中 ${name}（${JSON.stringify(m[0].slice(0, 40))}…），拒绝产出证据`);
    }
    for (const [name, re] of homePathPatterns()) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(s))) {
        if (!m[0].includes("<user>")) {
          throw new RedactionError(`${where}: 残留扫描命中 ${name}（${JSON.stringify(m[0].slice(0, 60))}），拒绝产出证据`);
        }
      }
    }
    if (/\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/.test(s)) {
      throw new RedactionError(`${where}: 残留扫描命中未映射的 UUID，拒绝产出证据`);
    }
  }

  return { redact, assertClean };
}

// env 只记键名；值只对白名单开放（且仍过脱敏）。凭据类键连「是否为空」
// 都只记 present 标记，不记长度（长度也是一种指纹）。
const PUBLIC_ENV_KEYS = new Set([
  "HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "TZ",
  "CLAUDE_CONFIG_DIR", "CODEX_HOME", "DSH_HOME", "MINIMAX_DATA_DIR",
  "MAVIS_DATA_DIR", "HERMES_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
  "XDG_CACHE_HOME", "XDG_STATE_HOME", "TERM", "NO_COLOR", "CI",
  "DISABLE_AUTOUPDATER", "DISABLE_TELEMETRY", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
  "DO_NOT_TRACK", "ANTHROPIC_BASE_URL", "OPENAI_BASE_URL", "NODE_ENV",
]);

export function describeEnv(env, redact) {
  const keys = Object.keys(env).sort();
  const publicValues = {};
  for (const k of keys) if (PUBLIC_ENV_KEYS.has(k)) publicValues[k] = redact(env[k]);
  return { keys, public_values: publicValues };
}

/**
 * 拉起一个进程并开始录制。返回会话对象：
 *   send(text) / closeStdin() / kill(signal) / closeStdout()
 *   waitForStdout(regex, timeoutMs) -> 原始 stdout 全文（未脱敏，仅供驱动逻辑用）
 *   exited: Promise
 *   finish(meta) -> 脱敏证据对象（残留扫描不过就抛 RedactionError）
 */
export function startRecording({
  command,
  args = [],
  env,
  cwd,
  timeoutMs = 30_000,
  killAfterMs = null,
  killSignal = "SIGKILL",
  closeStdoutAfterMs = null,
  secrets = [],
  pathMap = [],
  stdinMode = "pipe", // "pipe" | "ignore"（复刻适配器 stdio:["ignore",...]）
}) {
  const { redact, assertClean } = createRedactor({ secrets, pathMap });
  const t0 = Date.now();
  const now = () => Date.now() - t0;
  const streams = {
    stdout: { chunks: [], timing: [], bytes: 0 },
    stderr: { chunks: [], timing: [], bytes: 0 },
  };
  const stdinLog = [];
  let spawnError = null;
  let exitCode = null;
  let exitSignal = null;
  let timedOut = false;
  let killedByUs = null;
  let stdoutClosedByUs = null;
  let firstByteMs = null;

  let child;
  try {
    child = spawn(command, args, {
      cwd,
      env,
      stdio: [stdinMode, "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });
  } catch (err) {
    spawnError = err;
  }

  const waiters = [];
  const notify = () => {
    const text = Buffer.concat(streams.stdout.chunks).toString("utf8");
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].re.test(text)) {
        waiters[i].resolve(text);
        waiters.splice(i, 1);
      }
    }
  };

  let resolveExited;
  const exited = new Promise((r) => (resolveExited = r));
  const timers = [];
  let closed = false;

  if (child) {
    for (const name of ["stdout", "stderr"]) {
      child[name]?.on("data", (chunk) => {
        if (firstByteMs === null) firstByteMs = now();
        streams[name].chunks.push(chunk);
        streams[name].timing.push({ t_ms: now(), bytes: chunk.length });
        streams[name].bytes += chunk.length;
        if (name === "stdout") notify();
      });
    }
    child.on("error", (err) => {
      spawnError = err;
    });
    child.on("close", (code, signal) => {
      closed = true;
      exitCode = code;
      exitSignal = signal;
      for (const t of timers) clearTimeout(t);
      for (const w of waiters.splice(0)) w.resolve(Buffer.concat(streams.stdout.chunks).toString("utf8"));
      resolveExited();
    });
    child.stdin?.on("error", () => {}); // EPIPE 是被测形态的一部分，不炸录制器
  } else {
    resolveExited();
  }

  // Windows 没进程组：child.kill 只杀直系子进程。被测 CLI 常是 .cmd
  // 垫片，垫片死了、真正的 node 还握着 stdout，'close' 就永远不来，
  // 录制器会陪它挂下去。整树杀要 taskkill /T，杀不掉再掐管道收口。
  function forceTreeKill() {
    if (!child?.pid) return;
    if (process.platform === "win32") {
      try {
        const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        killer.on("error", () => { try { child.kill("SIGKILL"); } catch {} });
        return;
      } catch { /* 落到下面的单杀 */ }
    } else {
      try { process.kill(-child.pid, "SIGKILL"); return; } catch { /* 组已经没了 */ }
    }
    try { child.kill("SIGKILL"); } catch {}
  }

  function killTree(signal) {
    if (!child || closed) return;
    if (child.exitCode === null && child.signalCode === null) {
      killedByUs ??= { signal, t_ms: now() };
      try {
        if (signal === "SIGKILL") forceTreeKill();
        else if (process.platform !== "win32" && child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        try { child.kill(signal); } catch {}
      }
    }
    // 宽限：信号发了、'close' 还不来（孙进程握着管道是典型形态），
    // 就整树强杀并掐掉我们这头的管道。证据里 killed_by_recorder 记的
    // 还是最初那个信号，超时本身也照记，不因为收口就装成正常退出。
    timers.push(setTimeout(() => {
      if (closed) return;
      forceTreeKill();
      timers.push(setTimeout(() => {
        if (closed) return;
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.stdin?.destroy();
      }, 2_000));
    }, 5_000));
  }

  if (timeoutMs) {
    timers.push(setTimeout(() => { timedOut = true; killTree("SIGKILL"); }, timeoutMs));
  }
  if (killAfterMs !== null) timers.push(setTimeout(() => killTree(killSignal), killAfterMs));
  if (closeStdoutAfterMs !== null) {
    timers.push(setTimeout(() => {
      stdoutClosedByUs = { t_ms: now() };
      child?.stdout?.destroy();
    }, closeStdoutAfterMs));
  }

  return {
    child,
    exited,
    send(text) {
      stdinLog.push({ t_ms: now(), text });
      try { child?.stdin?.write(text); } catch {}
    },
    closeStdin() {
      stdinLog.push({ t_ms: now(), eof: true });
      try { child?.stdin?.end(); } catch {}
    },
    kill: killTree,
    stdoutText: () => Buffer.concat(streams.stdout.chunks).toString("utf8"),
    stderrText: () => Buffer.concat(streams.stderr.chunks).toString("utf8"),
    waitForStdout(re, ms = 10_000) {
      const text = this.stdoutText();
      if (re.test(text)) return Promise.resolve(text);
      return new Promise((resolve) => {
        const w = { re, resolve };
        waiters.push(w);
        setTimeout(() => {
          const i = waiters.indexOf(w);
          if (i >= 0) { waiters.splice(i, 1); resolve(this.stdoutText()); }
        }, ms);
      });
    },
    async finish(meta = {}) {
      await exited;
      // close 事件后数据已收完；再给管道一个 tick 保险。
      await new Promise((r) => setTimeout(r, 10));
      const evidence = {
        schema: "nexuscore.probe-evidence/1",
        ...meta,
        command: redact(command),
        argv: args.map((a) => redact(a)),
        cwd: redact(cwd),
        env: describeEnv(env ?? {}, redact),
        stdin: stdinLog.map((e) => (e.eof ? e : { t_ms: e.t_ms, text: redact(e.text) })),
        stdin_mode: stdinMode,
        exit: {
          code: exitCode,
          signal: exitSignal,
          // code（"ENOENT"）是跨平台的那个；errno 和 exit.code 是 libuv 的
          // 平台数字，同一个 ENOENT 在 Linux 是 -2、Windows 是 -4058
          // （UV_ENOENT）。两个都如实记，判形态看 code，别拿数字比。
          spawn_error: spawnError
            ? { code: spawnError.code ?? null, errno: spawnError.errno ?? null, message: redact(spawnError.message) }
            : null,
          timed_out: timedOut,
          timeout_ms: timeoutMs,
          killed_by_recorder: killedByUs,
          stdout_closed_by_recorder: stdoutClosedByUs,
        },
        timing: {
          duration_ms: now(),
          first_byte_ms: firstByteMs,
          stdout_chunks: streams.stdout.timing,
          stderr_chunks: streams.stderr.timing,
        },
      };
      for (const name of ["stdout", "stderr"]) {
        const raw = Buffer.concat(streams[name].chunks);
        const text = redact(raw.toString("utf8"));
        evidence[name] = {
          bytes: raw.length,
          // 哈希算在脱敏文本上：原始字节的哈希会成为秘密的指纹，不入库。
          redacted_sha256: createHash("sha256").update(text).digest("hex"),
          valid_utf8: Buffer.from(raw.toString("utf8"), "utf8").equals(raw),
          text,
        };
      }
      // 最后一道闸：整份证据序列化后扫残留，不过就不产出。
      assertClean(JSON.stringify(evidence), "evidence");
      return evidence;
    },
  };
}

/** 非交互场景的一步到位封装：写 stdin（可空）、关 stdin、等退出。 */
export async function recordProbe({ stdin = null, closeStdin = true, meta = {}, ...rest }) {
  const session = startRecording(rest);
  if (stdin !== null && rest.stdinMode !== "ignore") session.send(stdin);
  if (closeStdin && rest.stdinMode !== "ignore") session.closeStdin();
  return session.finish(meta);
}
