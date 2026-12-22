/**
 * B9 MCP / Skills / 插件 / 规则的统一配置面。
 *
 * 配置写进受管覆盖层（managed_extensions），不改用户外部原配置。
 * 生效口径如实分家：
 * - Claude Code / cc-haha：启用且批过的 MCP server 真进下一次运行的
 *   --mcp-config（工具桥生成配置时合并），工具也真放行。
 * - 其余家：配置面能配、能诊断，但运行注入还没接，清单里明说
 *   `runtime_injection: "not_wired"`，不拿只读展示冒充配置。
 * Skills/规则是受管文本：启用的规则按优先级拼进注入（见
 * `managedRulesText`，runtime 注入时带上）；skill 本体先做清单、
 * 启停、编辑和兼容性标注，不做市场（S1 第 20 节）。
 *
 * MCP server 是任意命令执行面：新增/启用进统一审批收件箱（B10），
 * 批了才 enabled。诊断真起进程做 MCP initialize + tools/list，
 * 坏命令给看得懂的原因；工具清单变化要提示。
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ERROR_CODES, HARNESS_NATIVE_SUPPORT, loc } from "@nexuscore/contracts";
import type { Store } from "../db.js";
import { HttpError } from "../errors.js";
import { localized } from "../locale.js";
import { assembleChildEnv } from "../adapters/child-env.js";
import { gateExecution } from "../security/execution-policy.js";
import { killTree, markRealChild, type ChildLike } from "../adapters/common/process.js";

export const MCP_WIRED_HARNESSES = ["claude-code", "cc-haha"];
export type ExtensionKind = "mcp" | "skill" | "plugin" | "rule";

export interface ExtensionRow {
  id: string; kind: string; name: string; harness: string | null;
  workspace_path: string | null; enabled: number; config_json: string;
  tools_json: string | null; last_diagnostic: string | null;
  created_at: string; updated_at: string;
}

export class ExtensionService {
  constructor(
    private readonly store: Store,
    private readonly now: () => string = () => new Date().toISOString(),
    private readonly newId: () => string = () => randomUUID(),
  ) {}

  private view(r: ExtensionRow): Record<string, unknown> {
    const config = JSON.parse(r.config_json) as Record<string, unknown>;
    // MCP 的 env 常带真 Key。主人面也只给键名不给值——CLI 列表、
    // 截图和日志都不该顺手把钥匙带出去。
    if (config["env"] && typeof config["env"] === "object") {
      config["env"] = Object.fromEntries(Object.keys(config["env"] as Record<string, unknown>).map((k) => [k, "••••••"]));
    }
    return {
      id: r.id, kind: r.kind, name: r.name, harness: r.harness,
      workspace_path: r.workspace_path, enabled: r.enabled === 1, config,
      tools: r.tools_json ? JSON.parse(r.tools_json) : null,
      last_diagnostic: r.last_diagnostic ? JSON.parse(r.last_diagnostic) : null,
      runtime_injection: r.kind === "mcp"
        ? (r.harness === null || MCP_WIRED_HARNESSES.includes(r.harness) ? "wired_claude_family" : "not_wired")
        : r.kind === "rule" ? "wired_injection" : (config["origin"] === "native_dir" ? "native_directory" : "catalog_only"),
      injection_note: r.kind === "mcp" && r.harness !== null && !MCP_WIRED_HARNESSES.includes(r.harness)
        ? localized(loc("这家的运行注入还没接：配置和诊断是真的，但下一次运行里还不会出现", "Runtime injection isn't wired for this harness yet: configuration and diagnostics are real, but it won't appear in the next run"))
        : null,
      created_at: r.created_at, updated_at: r.updated_at,
    };
  }

  list(filter: { kind?: string; harness?: string } = {}): Record<string, unknown> {
    const rows = this.store.db.prepare("SELECT * FROM managed_extensions ORDER BY kind, name").all() as unknown as ExtensionRow[];
    const items = rows.filter((r) => (!filter.kind || r.kind === filter.kind) && (!filter.harness || r.harness === filter.harness || r.harness === null))
      .map((r) => this.view(r));
    return {
      items,
      // NexusCore 自己的工具桥作为内置 MCP 出现在同一清单里。
      builtin: [{
        id: "builtin:nexuscore", kind: "mcp", name: "nexuscore", enabled: true, builtin: true,
        note: localized(loc("内置工具桥（团队、记忆、预算工具）。每轮按会话身份发轮次级凭据，工具清单随会话变；这里看得到它存在，关不掉——关了团队和记忆就断了。", "The built-in tool bridge (team, memory, budget tools). Each turn gets a turn-scoped credential for that session, so the tool list varies; it's listed here so you can see it, and it can't be switched off — teams and memory depend on it.")),
      }],
      wired_harnesses: MCP_WIRED_HARNESSES,
    };
  }

  create(body: { kind: ExtensionKind; name: string; harness?: string; workspace_path?: string; config?: Record<string, unknown>; content?: string; priority?: number }): Record<string, unknown> {
    if (!["mcp", "skill", "plugin", "rule"].includes(body.kind) || !body.name) {
      throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc("kind 和 name 必填", "kind and name are required"), loc("kind 取 mcp/skill/plugin/rule", "kind is mcp/skill/plugin/rule"));
    }
    if (body.kind === "mcp" && body.name.replace(/[^A-Za-z0-9_-]/g, "_") === "nexuscore") {
      // 受管 server 和内置桥同名，合并 MCP 配置时后写的会把工具桥
      // 整个顶掉——团队和记忆工具无声消失，模型还以为那就是桥。
      throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc("nexuscore 是内置工具桥的名字，不能用", "nexuscore is the built-in bridge's name and can't be reused"), loc("换个名字", "Pick another name"));
    }
    if (body.kind === "mcp") {
      if (typeof (body.config?.["command"]) !== "string" || body.config["command"].trim() === "") {
        throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc("MCP server 需要 config.command", "An MCP server needs config.command"), loc("比如 {\"command\":\"node\",\"args\":[\"server.mjs\"]}", "For example {\"command\":\"node\",\"args\":[\"server.mjs\"]}"));
      }
      validateMcpConfigFields(body.config);
    }
    const config = { ...(body.config ?? {}), ...(body.content !== undefined ? { content: body.content } : {}), ...(body.priority !== undefined ? { priority: body.priority } : {}) };
    const id = this.newId(); const ts = this.now();
    try {
      this.store.transaction(() => {
        // SQLite 的 UNIQUE 约束把 NULL 视为互不相等，harness/workspace_path 为空时需用 IS 语义查重。
        const dup = this.store.db.prepare(
          "SELECT id FROM managed_extensions WHERE kind=? AND name=? AND harness IS ? AND workspace_path IS ? LIMIT 1",
        ).get(body.kind, body.name, body.harness ?? null, body.workspace_path ?? null) as { id: string } | undefined;
        if (dup) throw new Error("UNIQUE constraint failed: managed_extensions");
        if (body.kind === "mcp") {
          const sanitized = body.name.replace(/[^A-Za-z0-9_-]/g, "_");
          const siblings = this.store.db.prepare(
            "SELECT name FROM managed_extensions WHERE kind='mcp' AND harness IS ? AND workspace_path IS ?",
          ).all(body.harness ?? null, body.workspace_path ?? null) as unknown as Array<{ name: string }>;
          if (siblings.some((s) => s.name.replace(/[^A-Za-z0-9_-]/g, "_") === sanitized)) {
            throw new Error("UNIQUE constraint failed: managed_extensions sanitized");
          }
        }
        this.store.db.prepare(
          "INSERT INTO managed_extensions (id,kind,name,harness,workspace_path,enabled,config_json,tools_json,last_diagnostic,created_at,updated_at) VALUES (?,?,?,?,?,0,?,NULL,NULL,?,?)",
        ).run(id, body.kind, body.name, body.harness ?? null, body.workspace_path ?? null, JSON.stringify(config), ts, ts);
      });
    } catch {
      throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc("同名扩展已经有了（同 kind/执行器/工作目录）", "An extension with that name already exists for this kind/harness/workspace"), loc("换个名字或改已有的", "Pick another name or edit the existing one"));
    }
    return this.get(id);
  }

  get(id: string): Record<string, unknown> {
    const r = this.store.db.prepare("SELECT * FROM managed_extensions WHERE id=?").get(id) as ExtensionRow | undefined;
    if (!r) throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc("扩展不存在", "That extension doesn't exist"), loc("检查 id", "Check the id"));
    return this.view(r);
  }
  private row(id: string): ExtensionRow { this.get(id); return this.store.db.prepare("SELECT * FROM managed_extensions WHERE id=?").get(id) as unknown as ExtensionRow; }

  patch(id: string, body: { config?: Record<string, unknown>; content?: string; priority?: number; name?: string }): Record<string, unknown> {
    const r = this.row(id);
    if (r.kind === "mcp" && body.config !== undefined) validateMcpConfigFields(body.config);
    const config = { ...JSON.parse(r.config_json), ...(body.config ?? {}), ...(body.content !== undefined ? { content: body.content } : {}), ...(body.priority !== undefined ? { priority: body.priority } : {}) };
    if (r.kind === "mcp" && typeof config["command"] !== "string") {
      throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc("MCP server 需要 config.command", "An MCP server needs config.command"), null);
    }
    // 改了命令就得重新批：启用状态不许跟着新命令偷渡，旧命令的诊断/工具清单也一并清掉。
    const commandChanged = body.config?.["command"] !== undefined || body.config?.["args"] !== undefined || body.config?.["env"] !== undefined;
    if (r.kind === "mcp" && body.name !== undefined) {
      const sanitized = body.name.replace(/[^A-Za-z0-9_-]/g, "_");
      if (sanitized === "nexuscore") {
        throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc("nexuscore 是内置工具桥的名字，不能用", "nexuscore is the built-in bridge's name and can't be reused"), loc("换个名字", "Pick another name"));
      }
      const siblings = this.store.db.prepare(
        "SELECT id, name FROM managed_extensions WHERE kind='mcp' AND id != ? AND harness IS ? AND workspace_path IS ?",
      ).all(id, r.harness, r.workspace_path) as unknown as Array<{ id: string; name: string }>;
      if (siblings.some((s) => s.name.replace(/[^A-Za-z0-9_-]/g, "_") === sanitized)) {
        throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc("归一化后与已有 MCP server 重名", "Name collides with an existing MCP server after sanitization"), loc("换个名字", "Pick another name"));
      }
    }
    if (commandChanged && r.kind === "mcp") {
      this.store.db.prepare("UPDATE managed_extensions SET config_json=?, name=?, enabled=0, tools_json=NULL, last_diagnostic=NULL, updated_at=? WHERE id=?")
        .run(JSON.stringify(config), body.name ?? r.name, this.now(), id);
    } else {
      this.store.db.prepare("UPDATE managed_extensions SET config_json=?, name=?, updated_at=? WHERE id=?")
        .run(JSON.stringify(config), body.name ?? r.name, this.now(), id);
    }
    return this.get(id);
  }

  remove(id: string): { removed: boolean } {
    this.row(id);
    this.store.db.prepare("DELETE FROM managed_extensions WHERE id=?").run(id);
    return { removed: true };
  }

  /**
   * 启用。MCP 进审批收件箱（任意命令执行面），返回审批条目；
   * skill/rule/plugin 是文本，直接启用。
   */
  requestEnable(id: string, confirm?: boolean): Record<string, unknown> {
    const r = this.row(id);
    // C2：MCP 的确认就是收件箱审批本身，不叠第二套；但 deny 在
    // 进收件箱之前就挡住。非 MCP 没有审批，confirm 档真要确认。
    gateExecution(this.store, { action: "extension_enable", actor: "owner", objectKind: "extension", objectId: id, confirmed: confirm === true, alreadyApproved: r.kind === "mcp", detail: { kind: r.kind, harness: r.harness } });
    if (r.kind !== "mcp") {
      this.store.db.prepare("UPDATE managed_extensions SET enabled=1, updated_at=? WHERE id=?").run(this.now(), id);
      return { extension: this.get(id), approval: null };
    }
    const config = JSON.parse(r.config_json) as { command: string; args?: unknown };
    const args = Array.isArray(config.args) ? config.args.map((a) => String(a)) : [];
    const approvalId = this.newId(); const ts = this.now();
    const action = { extension_id: id, command: config.command, args, harness: r.harness };
    this.store.db.prepare(
      `INSERT INTO approval_items (id,kind,status,session_id,turn_id,harness,instance_id,mission_id,action_kind,
       tool_name,summary,detail_json,action_hash,scope_key,risk,supports_modify,version,created_at,expires_at,
       decided_at,decision,decided_by,decision_reason,consumed_at)
       VALUES (?,?, 'pending',NULL,NULL,?,NULL,NULL,'command',?,?,?,?,NULL,'high',0,1,?,?,NULL,NULL,NULL,NULL,NULL)`,
    ).run(approvalId, "mcp_enable", r.harness, r.name,
      `启用 MCP server「${r.name}」：${config.command} ${args.join(" ")}（它能在你的电脑上跑任意命令，工具由模型调用）`,
      JSON.stringify(action),
      createHash("sha256").update(JSON.stringify(action)).digest("hex"),
      ts, new Date(Date.parse(ts) + 7 * 86_400_000).toISOString());
    return { extension: this.get(id), approval: { id: approvalId, kind: "mcp_enable" },
      note: localized(loc("已进审批收件箱，批了才启用", "It's in the approval inbox; it turns on only if you approve")) };
  }

  disable(id: string): Record<string, unknown> {
    this.row(id);
    this.store.db.prepare("UPDATE managed_extensions SET enabled=0, updated_at=? WHERE id=?").run(this.now(), id);
    return this.get(id);
  }

  /** 审批决定回流（routes 在 decide 后调）。 */
  applyApproval(approvalId: string, approved: boolean): void {
    const item = this.store.db.prepare("SELECT * FROM approval_items WHERE id=? AND kind='mcp_enable'").get(approvalId) as { detail_json: string } | undefined;
    if (!item) return;
    const { extension_id } = JSON.parse(item.detail_json) as { extension_id: string };
    if (approved) this.store.db.prepare("UPDATE managed_extensions SET enabled=1, updated_at=? WHERE id=?").run(this.now(), extension_id);
  }

  /** 真诊断：起进程，MCP initialize + tools/list，超时就杀。 */
  async diagnose(id: string, timeoutMs = 8000): Promise<Record<string, unknown>> {
    const r = this.row(id);
    if (r.kind !== "mcp") return { ok: true, kind: r.kind, note: "文本扩展没有进程可诊断" };
    const config = JSON.parse(r.config_json) as { command: string; args?: string[]; env?: Record<string, string> };
    const result = await probeMcp(config.command, config.args ?? [], config.env, timeoutMs);
    const prevTools = r.tools_json ? (JSON.parse(r.tools_json) as string[]) : null;
    const changed = result.ok && prevTools !== null && JSON.stringify([...prevTools].sort()) !== JSON.stringify([...(result.tools ?? [])].sort());
    const diagnostic = { ...result, tools_changed: changed, at: this.now(),
      ...(changed ? { warning: localized(loc("工具清单和上次不一样了，看清新工具再继续用", "The tool list changed since last time; look at the new tools before relying on it")) } : {}) };
    this.store.db.prepare("UPDATE managed_extensions SET tools_json=?, last_diagnostic=?, updated_at=? WHERE id=?")
      .run(result.ok ? JSON.stringify(result.tools ?? []) : r.tools_json, JSON.stringify(diagnostic), this.now(), id);
    return diagnostic;
  }

  /**
   * 扫描已登记实例及可选工作区中的原生 skills / plugins 目录（仅元数据，绝不读凭据文件、忽略符号链接）。
   */
  scanNativeDirs(
    instances: Array<{ id: string; name: string; harness: string; home_path: string | null }>,
    workspace: string | null = null,
  ): {
    sources: Array<{
      instance_id: string | null;
      instance_name: string | null;
      harness: string | null;
      scope: "instance_home" | "workspace";
      kind: "skill" | "plugin";
      dir: string;
      exists: boolean;
      items: Array<{ name: string; form: "directory" | "file"; path: string; bytes: number | null }>;
    }>;
  } {
    const sources: Array<{
      instance_id: string | null;
      instance_name: string | null;
      harness: string | null;
      scope: "instance_home" | "workspace";
      kind: "skill" | "plugin";
      dir: string;
      exists: boolean;
      items: Array<{ name: string; form: "directory" | "file"; path: string; bytes: number | null }>;
    }> = [];
    const readDirSafe = (dir: string) => {
      try {
        const st = lstatSync(dir);
        if (!st.isDirectory() || st.isSymbolicLink()) return null;
        const items: Array<{ name: string; form: "directory" | "file"; path: string; bytes: number | null }> = [];
        for (const name of readdirSync(dir).sort()) {
          if (name.startsWith(".")) continue;
          const full = join(dir, name);
          try {
            const cst = lstatSync(full);
            if (cst.isSymbolicLink()) continue;
            items.push({
              name,
              form: cst.isDirectory() ? "directory" : "file",
              path: full,
              bytes: cst.isFile() ? cst.size : null,
            });
          } catch { /* 跳过不可读条目 */ }
        }
        return items;
      } catch {
        return null;
      }
    };
    for (const inst of instances) {
      if (inst.home_path === null) continue;
      const spec = HARNESS_NATIVE_SUPPORT[inst.harness];
      if (!spec) continue;
      for (const asset of spec.assets) {
        if (asset.kind !== "skills" && asset.kind !== "plugins") continue;
        const kind: "skill" | "plugin" = asset.kind === "skills" ? "skill" : "plugin";
        for (const rel of asset.relative_paths) {
          const dir = join(inst.home_path, rel);
          const items = readDirSafe(dir);
          sources.push({
            instance_id: inst.id,
            instance_name: inst.name,
            harness: inst.harness,
            scope: "instance_home",
            kind,
            dir,
            exists: items !== null,
            items: items ?? [],
          });
        }
      }
    }
    if (workspace) {
      const wsDirs: Array<{ kind: "skill" | "plugin"; rel: string }> = [
        { kind: "skill", rel: "skills" },
        { kind: "skill", rel: ".claude/skills" },
        { kind: "plugin", rel: "plugins" },
      ];
      for (const entry of wsDirs) {
        const dir = join(workspace, entry.rel);
        const items = readDirSafe(dir);
        if (items === null) continue;
        sources.push({
          instance_id: null,
          instance_name: null,
          harness: null,
          scope: "workspace",
          kind: entry.kind,
          dir,
          exists: true,
          items,
        });
      }
    }
    return { sources };
  }

  /** 将扫描到的原生 skills / plugins 幂等登记到 managed_extensions（保留目录原貌，不复制可执行代码、不读凭据）。 */
  syncNativeDirs(
    instances: Array<{ id: string; name: string; harness: string; home_path: string | null }>,
    workspace: string | null = null,
  ): { discovered: number; inserted: number; updated: number; items: Record<string, unknown>[] } {
    const scan = this.scanNativeDirs(instances, workspace);
    let discovered = 0;
    let inserted = 0;
    let updated = 0;
    const synced: Record<string, unknown>[] = [];
    const ts = this.now();
    for (const source of scan.sources) {
      for (const item of source.items) {
        discovered += 1;
        const wsVal = source.scope === "workspace" ? workspace : null;
        const existing = this.store.db
          .prepare(
            "SELECT * FROM managed_extensions WHERE kind = ? AND name = ? AND COALESCE(harness, '') = COALESCE(?, '') AND COALESCE(workspace_path, '') = COALESCE(?, '')",
          )
          .get(source.kind, item.name, source.harness, wsVal) as ExtensionRow | undefined;
        const meta = {
          origin: "native_dir",
          source_scope: source.scope,
          source_dir: source.dir,
          source_path: item.path,
          instance_id: source.instance_id,
          form: item.form,
          bytes: item.bytes,
        };
        if (existing) {
          let prevCfg: Record<string, unknown> = {};
          try { prevCfg = JSON.parse(existing.config_json) as Record<string, unknown>; } catch { prevCfg = {}; }
          this.store.db
            .prepare("UPDATE managed_extensions SET config_json = ?, updated_at = ? WHERE id = ?")
            .run(JSON.stringify({ ...prevCfg, ...meta }), ts, existing.id);
          updated += 1;
          synced.push(this.view(this.store.db.prepare("SELECT * FROM managed_extensions WHERE id = ?").get(existing.id) as unknown as ExtensionRow));
        } else {
          const id = this.newId();
          this.store.db
            .prepare(
              "INSERT INTO managed_extensions (id,kind,name,harness,workspace_path,enabled,config_json,tools_json,last_diagnostic,created_at,updated_at) VALUES (?,?,?,?,?,1,?,NULL,NULL,?,?)",
            )
            .run(id, source.kind, item.name, source.harness, wsVal, JSON.stringify(meta), ts, ts);
          inserted += 1;
          synced.push(this.view(this.store.db.prepare("SELECT * FROM managed_extensions WHERE id = ?").get(id) as unknown as ExtensionRow));
        }
      }
    }
    return { discovered, inserted, updated, items: synced };
  }
}

export function probeMcp(command: string, args: string[], env: Record<string, string> | undefined, timeoutMs: number): Promise<{ ok: boolean; tools?: string[]; server?: unknown; error?: string }> {
  return new Promise((resolve) => {
    let child;
    // D9/C5：MCP server 是用户配的任意命令，诊断时它以前继承全部
    // 服务端环境——主人令牌、别家的 Key 全在里面。现在走和适配器
    // 同一份白名单，只加它自己声明的 env；自己成组，超时整树杀，
    // 孙进程不许留着握管道。
    try { child = spawn(command, args, { env: assembleChildEnv({ injected: env ?? {} }), stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true }); markRealChild(child); }
    catch (e) { resolve({ ok: false, error: `起不来：${e instanceof Error ? e.message : String(e)}` }); return; }
    let out = ""; let err = ""; let done = false;
    const finish = (v: { ok: boolean; tools?: string[]; server?: unknown; error?: string }) => {
      if (done) return; done = true; clearTimeout(timer);
      killTree(child as unknown as ChildLike, process.platform);
      resolve(v);
    };
    const timer = setTimeout(() => finish({ ok: false, error: `超时 ${timeoutMs}ms 没回 MCP 握手${err ? `；stderr：${err.slice(0, 300)}` : "（它可能根本不是 MCP server）"}` }), timeoutMs);
    child.on("error", (e) => finish({ ok: false, error: `命令起不来（${command}）：${e.message}。检查命令在 PATH 里、路径写对了。` }));
    child.stderr?.on("data", (d) => { err += String(d); });
    child.stdout?.on("data", (d) => {
      out += String(d);
      for (const line of out.split("\n")) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line) as { id?: number; result?: { tools?: Array<{ name: string }>; serverInfo?: unknown } };
          if (msg.id === 2 && msg.result) { finish({ ok: true, tools: (msg.result.tools ?? []).map((t) => t.name) }); return; }
        } catch { /* 半行，等下一块 */ }
      }
    });
    child.on("exit", (code) => { if (!done) setTimeout(() => finish({ ok: false, error: `进程退出了（码 ${code}）${err ? `：${err.slice(0, 300)}` : ""}` }), 100); });
    child.stdin?.on("error", () => undefined);
    const send = (o: unknown) => {
      try {
        child.stdin?.write(JSON.stringify(o) + "\n");
      } catch {
        // 管道已关闭时由 exit 回调收口，避免未捕获 EPIPE。
      }
    };
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "nexuscore", version: "0.1" } } });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  });
}

export function validateMcpConfigFields(config: Record<string, unknown>): void {
  if (config["args"] !== undefined && (!Array.isArray(config["args"]) || !config["args"].every((a) => typeof a === "string"))) {
    throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc("MCP config.args 必须是字符串数组", "MCP config.args must be an array of strings"), null);
  }
  if (config["env"] !== undefined) {
    const env = config["env"];
    if (env === null || typeof env !== "object" || Array.isArray(env) || !Object.values(env as Record<string, unknown>).every((v) => typeof v === "string")) {
      throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc("MCP config.env 必须是字符串键值对象", "MCP config.env must be a string-to-string object"), null);
    }
  }
}

/** 工具桥合并用：这个 harness/工作目录下启用且批过的 MCP server。 */
export function enabledMcpServers(store: Store, harness: string, workspace: string | null): Array<{ name: string; command: string; args: string[]; env?: Record<string, string>; tools: string[] | null }> {
  if (!MCP_WIRED_HARNESSES.includes(harness)) return [];
  const rows = store.db.prepare("SELECT * FROM managed_extensions WHERE kind='mcp' AND enabled=1").all() as unknown as ExtensionRow[];
  return rows.filter((r) => r.name.replace(/[^A-Za-z0-9_-]/g, "_") !== "nexuscore" && (r.harness === null || r.harness === harness) && (r.workspace_path === null || r.workspace_path === workspace))
    .map((r) => {
      const c = JSON.parse(r.config_json) as { command: string; args?: unknown; env?: Record<string, string> };
      const args = Array.isArray(c.args) ? c.args.map((a) => String(a)) : [];
      return { name: r.name.replace(/[^A-Za-z0-9_-]/g, "_"), command: c.command, args, ...(c.env ? { env: c.env } : {}), tools: r.tools_json ? JSON.parse(r.tools_json) : null };
    });
}

/** 启用的受管规则，按优先级（小的先）拼。优先级可见可配就在这。 */
export function managedRulesText(store: Store, workspace: string | null): string {
  const rows = store.db.prepare("SELECT * FROM managed_extensions WHERE kind='rule' AND enabled=1").all() as unknown as ExtensionRow[];
  const applicable = rows.filter((r) => r.workspace_path === null || r.workspace_path === workspace)
    .map((r) => ({ r, c: JSON.parse(r.config_json) as { content?: string; priority?: number } }))
    .sort((a, b) => (a.c.priority ?? 100) - (b.c.priority ?? 100));
  if (applicable.length === 0) return "";
  return ["## 用户在 NexusCore 里配的规则（按优先级）", ...applicable.map(({ r, c }) => `### ${r.name}${r.workspace_path ? "（项目级）" : "（全局）"}\n${c.content ?? ""}`)].join("\n\n");
}
