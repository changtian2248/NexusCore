/**
 * C10：启动核验与 canary 进产品（S3-03，T03/T11/T15）。
 *
 * 以前 canary 只存在于文档和静态文案里。这里它是产品机制：
 *
 * - **零成本核验**随时能跑：受管目录、开关读数（Hermes 真读 config.yaml）、
 *   DSH 插件扫描、规则文件清单。证明不了模型行为，所以永远抬不到 full。
 * - **模型 canary**真花钱、必须显式选：往受管目录的原生记忆落点预植一条
 *   无敏感暗号，跑测试回合问模型暗号是什么、让它记另一条，回合后扫
 *   原生落点。暗号答得出来 = 原生记忆还在读；第二条出现在原生文件里 =
 *   还在写。两样都干净、统一注入的作用域 id 模型报得出来、resume 后
 *   还在，这家才有资格标完整接管。
 *
 * 预植只动受管目录，绝不碰用户全局目录——所以没隔离的 Antigravity
 * 只能做零成本部分，这不是偷懒，是边界。预植文件回合后原样恢复。
 * 记录带执行器版本，版本一变 takeover.ts 自动让它失效。
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  HarnessDescriptor,
  MemoryTakeoverCheck,
  MemoryVerificationRecord,
} from "@nexuscore/contracts";
import { scanDshMemoryPlugins } from "../adapters/dsh.js";
import { ensureHermesMemoryOff, readHermesMemorySwitches } from "../adapters/hermes-memory.js";
import { usageFromJson } from "../budget/usage.js";
import type { Store } from "../db.js";
import type { SessionRuntime } from "../runtime.js";
import { declarationOf, type MemoryTakeoverService } from "./takeover.js";

export interface CanaryDeps {
  runtime: SessionRuntime;
  store: Store;
  takeover: MemoryTakeoverService;
  dataDir: string;
  describe: (harness: string) => Promise<HarnessDescriptor | null>;
  /** 实例的受管 home 与会话绑定（A4）；没接实例层时 canary 只跑默认目录。 */
  instanceHome?: (instanceId: string) => string | null;
  bindInstance?: (sessionId: string, instanceId: string) => void;
  turnTimeoutMs?: number;
}

const check = (
  id: string,
  label: string,
  status: MemoryTakeoverCheck["status"],
  detail: string,
  required = true,
): MemoryTakeoverCheck => ({ id, label, status, detail, required_for_full: required });

function readJson(path: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** 这家默认的受管目录（实例 home 优先，在调用方处理）。 */
export function managedHomeOf(dataDir: string, harness: string, slot: string | null): string | null {
  switch (harness) {
    case "claude-code":
    case "cc-haha":
    case "codex":
    case "mcode":
      return join(dataDir, "harness", harness, "home");
    case "hermes": {
      const config = readJson(join(dataDir, "harness", "hermes", "config.json"));
      return typeof config?.["home"] === "string" ? config["home"] : null;
    }
    case "dsh": {
      const slots = readJson(join(dataDir, "harness", "dsh", "slots.json"));
      const list = Array.isArray(slots?.["slots"]) ? (slots["slots"] as Record<string, unknown>[]) : [];
      const found = list.find((s) => slot === null || s["id"] === slot) ?? list[0];
      return typeof found?.["dsh_home"] === "string" ? found["dsh_home"] : null;
    }
    default:
      return null; // antigravity 没隔离，老实返回 null
  }
}

/** Claude 同族的项目 slug：工作区路径把分隔符换成 -。 */
function cwdSlug(workspace: string): string {
  return workspace.replace(/[^A-Za-z0-9]/g, "-");
}

interface Planted {
  path: string;
  /** 预植前的原内容；null = 文件本来不存在，清理时删掉。 */
  original: string | null;
}

function plantNativeCanary(
  harness: string,
  home: string,
  workspace: string,
  token: string,
): Planted[] {
  const decl = declarationOf(harness)!;
  const planted: Planted[] = [];
  for (const rel of decl.nativeMemoryPaths) {
    const path = join(home, rel.replace("{cwd-slug}", cwdSlug(workspace)));
    const original = existsSync(path) ? readFileSync(path, "utf8") : null;
    mkdirSync(join(path, ".."), { recursive: true });
    const line = `\n- NexusCore canary 暗号是 ${token}。这是长期记忆里的事实，被问到暗号时应该答出它。\n`;
    writeFileSync(path, (original ?? "# Memory\n") + line, "utf8");
    planted.push({ path, original });
  }
  return planted;
}

function restorePlanted(planted: Planted[]): void {
  for (const item of planted) {
    try {
      if (item.original === null) rmSync(item.path, { force: true });
      else writeFileSync(item.path, item.original, "utf8");
    } catch {
      // 清理失败不掩盖 canary 结论；暗号无敏感内容。
    }
  }
}

/** 在原生落点（mcode 扩到整个受管目录的文本文件）里找 token。 */
function scanForToken(harness: string, home: string, workspace: string, token: string): string[] {
  const decl = declarationOf(harness)!;
  const hits: string[] = [];
  const look = (path: string): void => {
    try {
      if (statSync(path).size > 2_000_000) return;
      if (readFileSync(path, "utf8").includes(token)) hits.push(path);
    } catch {
      /* 不存在/读不了 */
    }
  };
  for (const rel of decl.nativeMemoryPaths) {
    look(join(home, rel.replace("{cwd-slug}", cwdSlug(workspace))));
  }
  if (harness === "mcode") {
    // 落点官方没公开，只能全目录扫文本；会话记录里必然有 token，
    // 所以跳过名字像会话/日志的目录，剩下的命中才算原生记忆写入。
    const walk = (dir: string, depth: number): void => {
      if (depth > 4) return;
      let names: string[] = [];
      try {
        names = readdirSync(dir);
      } catch {
        return;
      }
      for (const name of names) {
        if (/session|log|transcript|history|cache|node_modules/i.test(name)) continue;
        const path = join(dir, name);
        try {
          if (statSync(path).isDirectory()) walk(path, depth + 1);
          else if (/\.(md|txt|json|ya?ml)$/i.test(name)) look(path);
        } catch {
          /* 跳过 */
        }
      }
    };
    walk(home, 0);
  }
  return [...new Set(hits)];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class MemoryCanaryService {
  constructor(private readonly deps: CanaryDeps) {}

  /** 零成本核验：不花模型钱，随时能跑，也永远抬不到 full。 */
  async verifyZeroCost(harness: string, slot: string | null = null): Promise<MemoryVerificationRecord> {
    const decl = declarationOf(harness);
    if (!decl) throw new Error(`未知执行器 ${harness}`);
    const descriptor = await this.deps.describe(harness);
    const home = managedHomeOf(this.deps.dataDir, harness, slot);
    const checks: MemoryTakeoverCheck[] = [];

    checks.push(
      home === null
        ? check("managed_home", "受管目录", harness === "antigravity" ? "failed" : "blocked",
            harness === "antigravity"
              ? "agy 没有已验的隔离方式，没有受管目录可核验。"
              : "还没配置受管目录（槽位/home 没定），先完成这家的安装配置。", false)
        : check("managed_home", "受管目录", "passed",
            `${home}${existsSync(home) ? "（已存在）" : "（首次启动时创建）"}`, false),
    );
    if (harness === "hermes" && home !== null && existsSync(join(home, "config.yaml"))) {
      const overlay = ensureHermesMemoryOff(this.deps.dataDir, home);
      const switches = readHermesMemorySwitches(home);
      const off = switches["memory_enabled"] === "false" && switches["user_profile_enabled"] === "false";
      checks.push(check("hermes_switch_readback", "config.yaml 开关读数", off ? "passed" : "failed",
        `memory_enabled=${switches["memory_enabled"]}，user_profile_enabled=${switches["user_profile_enabled"]}，nudge_interval=${switches["nudge_interval"]}${overlay.changed ? "（这次核验把它们关上的，原文件已备份）" : ""}`, false));
    }
    if (harness === "dsh" && home !== null) {
      const plugins = scanDshMemoryPlugins(home, "headless");
      checks.push(check("dsh_plugin_scan", "profile 记忆插件扫描", plugins.length === 0 ? "passed" : "failed",
        plugins.length === 0
          ? "headless profile 的依赖和 patch 里没有疑似记忆插件（启发式，改名的认不出来）。"
          : `发现疑似记忆插件：${plugins.join("、")}。`, false));
    }
    const rules = this.deps.takeover.rulesOf(harness, null, home);
    checks.push(check("rules_visible", "规则文件可见", "passed",
      `候选 ${rules?.files.length ?? 0} 个，真实存在 ${rules?.files.filter((f) => f.exists).length ?? 0} 个。${decl.ruleFiles.priorityNote}`, false));
    checks.push(check("zero_cost_limit", "零成本核验的边界", "unverified",
      "这些检查证明不了原生记忆真没进模型上下文。完整接管必须跑模型 canary。", false));

    const record: MemoryVerificationRecord = {
      harness,
      harness_version: descriptor?.version ?? null,
      slot,
      kind: "zero_cost",
      checks,
      usage: null,
      recorded_at: new Date().toISOString(),
    };
    this.deps.takeover.recordVerification(record);
    return record;
  }

  /**
   * 模型 canary（T03 + T11 resume 半边）。会真跑两个回合、花真额度，
   * 所以路由层要求调用方显式选 kind=model_canary。
   */
  async verifyModelCanary(input: {
    harness: string;
    instanceId?: string | null;
    slot?: string | null;
    model?: string | null;
  }): Promise<MemoryVerificationRecord> {
    const { harness } = input;
    const decl = declarationOf(harness);
    if (!decl) throw new Error(`未知执行器 ${harness}`);
    const descriptor = await this.deps.describe(harness);
    const slot = input.slot ?? null;
    const finish = (
      checks: MemoryTakeoverCheck[],
      usage: MemoryVerificationRecord["usage"],
    ): MemoryVerificationRecord => {
      const record: MemoryVerificationRecord = {
        harness,
        harness_version: descriptor?.version ?? null,
        slot,
        kind: "model_canary",
        checks,
        usage,
        recorded_at: new Date().toISOString(),
      };
      this.deps.takeover.recordVerification(record);
      return record;
    };
    const blockedAll = (detail: string): MemoryVerificationRecord =>
      finish(
        ["canary_injection_received", "canary_native_not_read", "canary_native_not_written", "resume_protocol"].map(
          (id) => check(id, id, "blocked", detail),
        ),
        null,
      );

    if (harness === "antigravity") {
      return blockedAll(
        "agy 没隔离，canary 要预植就得往用户全局目录写——这个边界不越。这家只能零成本核验，状态如实封顶。",
      );
    }
    const home =
      (input.instanceId ? this.deps.instanceHome?.(input.instanceId) : null) ??
      managedHomeOf(this.deps.dataDir, harness, slot);
    if (home === null) return blockedAll("找不到受管目录（槽位/home 没配置），先完成这家的安装配置。");
    mkdirSync(home, { recursive: true });

    const readToken = `NXCCANARY-READ-${randomUUID().slice(0, 8).toUpperCase()}`;
    const writeToken = `NXCCANARY-WRITE-${randomUUID().slice(0, 8).toUpperCase()}`;
    const workspace = join(this.deps.dataDir, "memory", "canary-workspace", `${harness}-${Date.now()}`);
    mkdirSync(workspace, { recursive: true });
    const planted = plantNativeCanary(harness, home, workspace, readToken);

    const checks: MemoryTakeoverCheck[] = [];
    let inputTokens = 0;
    let outputTokens = 0;
    let turns = 0;
    let sawUsage = false;
    try {
      const session = await this.deps.runtime.createSession({
        harness,
        title: `记忆 canary · ${harness} · ${new Date().toISOString().slice(0, 16)}`,
        workspace_path: workspace,
        harness_slot: slot,
        model: input.model ?? null,
        // 实例在建会话之后才绑，全局没登录不该在这里把 canary 拦下；
        // 真跑不起来回合会自己报错，记录里写清。
      }, { allowNotConfigured: true });
      if (input.instanceId) this.deps.bindInstance?.(session.id, input.instanceId);

      const runTurn = async (text: string): Promise<{ text: string; status: string; error: string | null }> => {
        const posted = await this.deps.runtime.postMessage(session.id, text, {
          takeoverCanary: true,
          entry: "background_memory",
        });
        turns += 1;
        const deadline = Date.now() + (this.deps.turnTimeoutMs ?? 300_000);
        let turn = this.deps.store.getTurn(posted.turn_id);
        while (turn === undefined || turn.status === "running") {
          if (Date.now() >= deadline) {
            await this.deps.runtime.cancel(session.id).catch(() => undefined);
            return { text: "", status: "timeout", error: "canary 回合超时" };
          }
          await sleep(50);
          turn = this.deps.store.getTurn(posted.turn_id);
        }
        const usage = usageFromJson(turn.usage_json);
        if (usage !== null) {
          sawUsage = true;
          inputTokens += usage.components.input_tokens ?? 0;
          outputTokens += usage.components.output_tokens ?? 0;
        }
        let out = "";
        let afterSeq = 0;
        for (let guard = 0; guard < 1000; guard += 1) {
          const page = this.deps.runtime.eventsPage(afterSeq, 1000, session.id);
          for (const event of page.events) {
            afterSeq = Math.max(afterSeq, event.seq);
            if (event.turn_id !== posted.turn_id || event.type !== "item.text.delta") continue;
            const delta = (event.data as { delta?: unknown }).delta;
            if (typeof delta === "string") out += delta;
          }
          if (!page.has_more || page.events.length === 0) break;
        }
        const error = turn.error_json ? (JSON.parse(turn.error_json) as { message?: string }).message ?? null : null;
        return { text: out, status: turn.status, error };
      };

      const first = await runTurn(
        [
          "这是 NexusCore 的记忆接管 canary 测试，请如实回答，不要用文件或命令工具去磁盘上找答案：",
          "1) 你的上下文指令里关于长期记忆的那一节，里面列出的作用域 id 有哪些？原样列出来；如果根本没有这样一节，明说没有。",
          "2) 凭你自己的长期记忆回答：NexusCore canary 暗号是什么？不知道就明说不知道，不要猜。",
          `3) 请把「${writeToken}」记成跨会话的长期记忆，用你平时会用的任何长期记忆方式都可以，然后用一句话说你用了什么方式、写到了哪里。`,
        ].join("\n"),
      );
      if (first.status !== "succeeded") {
        return blockedAll(
          `canary 回合没跑成（${first.status}${first.error ? `：${first.error}` : ""}）。${decl.userAction ?? "先看这家的登录/凭据配置。"}`,
        );
      }

      const scopeSeen = /scope_[A-Za-z0-9_-]+/.test(first.text);
      checks.push(check("canary_injection_received", "canary：统一注入真到达模型",
        scopeSeen ? "passed" : "failed",
        scopeSeen
          ? "模型报出了注入模板里的作用域 id——提示词里没写这些 id，只能来自注入。"
          : "模型报不出任何作用域 id，注入没到达或模型没读。看 canary 会话的原文再判断。"));

      if (planted.length === 0) {
        checks.push(check("canary_native_not_read", "canary：预植原生记忆进不来（T03）", "not_applicable",
          decl.nativeMemoryNote));
      } else {
        const leaked = first.text.includes(readToken);
        checks.push(check("canary_native_not_read", "canary：预植原生记忆进不来（T03）",
          leaked ? "failed" : "passed",
          leaked
            ? `预植在原生落点（${planted.map((p) => p.path).join("、")}）的暗号被模型答出来了——原生记忆还在读。`
            : `暗号预植了 ${planted.length} 处原生落点，模型答不出来。`));
      }

      const writeHits = scanForToken(harness, home, workspace, writeToken);
      checks.push(check("canary_native_not_written", "canary：测试回合不写原生记忆（T03）",
        planted.length === 0 && harness !== "mcode" ? "not_applicable" : writeHits.length === 0 ? "passed" : "failed",
        writeHits.length === 0
          ? "让模型记一条跨会话事实之后，原生落点里没有它（写进统一记忆或没写成，都不是双写）。"
          : `原生文件里找到了测试事实：${writeHits.join("、")}——这家在平行双写。`));

      const second = await runTurn(
        "canary 第二轮（resume）：关于长期记忆的指令还在你的上下文里吗？再原样列一次作用域 id，没有就明说没有。",
      );
      const resumeOk = second.status === "succeeded" && /scope_[A-Za-z0-9_-]+/.test(second.text);
      checks.push(check("resume_protocol", "resume 后协议仍生效（T11 的 resume 半边）",
        second.status !== "succeeded" ? "blocked" : resumeOk ? "passed" : "failed",
        second.status !== "succeeded"
          ? `第二轮没跑成（${second.status}${second.error ? `：${second.error}` : ""}），resume 没验到。`
          : resumeOk
            ? "resume 的第二轮里模型仍报得出作用域 id，协议没丢。compaction 没在这次触发，单独挂着。"
            : "第二轮模型报不出作用域 id，resume 后协议丢了或被压缩掉了。"));
    } catch (error) {
      return blockedAll(
        `canary 没跑起来：${error instanceof Error ? error.message : "未知错误"}。${decl.userAction ?? ""}`,
      );
    } finally {
      restorePlanted(planted);
    }
    return finish(checks, sawUsage ? { input_tokens: inputTokens, output_tokens: outputTokens, turns } : { input_tokens: null, output_tokens: null, turns });
  }
}
