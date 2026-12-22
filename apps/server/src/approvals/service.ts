/**
* A7 审批服务：统一收件箱的工具层 + 等待中的轮次。
*
* 适配器（Codex RPC）或工具桥（Claude --permission-prompt-tool）收到
* 原生审批请求后调 requestToolApproval，promise 挂着期间原生进程真
* 阻塞着、轮次状态真写 waiting_approval。用户在收件箱里决定，决定
* 从这里回流到那个 promise，适配器再真回给原生进程。没有第二条路：
* 智能体的轮次凭据碰不到决定端点（C1 的鉴权钩子），桥上也没有
* 「批准」工具。
*
* 几条硬规矩，测试逐条钉着：
* - 超时和沉默永远等于拒绝。过期条目再决定直接报错，不执行。
* - 批准绑定具体动作和版本：决定必须回带 action_hash + version，
* 对不上就拒。已决定/已消费的条目不可重放。
* - 「批准一次」就是一次：同类动作下次还得再问，除非选了本会话批准。
* - 本会话批准绑会话+作用域键（工具+目标目录/命令头），带有效期，
* 不是永久白名单；靠授权放行的每一次也落一条条目，查得到。
* - 原文参数不落库。库里只有脱敏摘要和哈希；修改条件用的原文只活
* 在内存里等决定，轮次没了就没了。
*
* 使命的决策现在住在自己的 decisions 表和
* DecisionService 里，有自己的 UI 和状态机（周期阻塞、版本、响应）。
* 任务书 A7 第 4 条说统一队列的数据模型在这一包定、工具审批由我
* 接通、其余条目由各分册接——所以这里把 mission_decision 等 kind
* 和共用字段定死，但不迁使命的数据、也不假装收件箱里已经有使命
* 决策。迁移归使命分册（B 线），它要做的是把 DecisionService 的
* 写入改到这张表、UI 读统一列表。策略引擎那半边我接了：使命会话
* 的工具审批在进收件箱之前先过 evaluatePolicy（硬拒直接拒、不进
* 队列），判定从此在执行路径上，不再只有一个查询端点。
*/
import { createHash, randomUUID} from "node:crypto";
import { isAbsolute, relative, resolve} from "node:path";
import {
ERROR_CODES,
type ApprovalActionKind,
type ApprovalDecideBody,
type ApprovalItem,
type ApprovalOutcome,
type ApprovalRiskLevel,
type NativeApprovalRequest,
type PolicyActionCategory,
} from "@nexuscore/contracts";
import type { Store} from "../db.js";
import { HttpError} from "../errors.js";
import { evaluatePolicy, latestPolicyConfig} from "../missions/policy.js";
import { redactText} from "../tool-bridge/redact.js";
import { loc } from "@nexuscore/contracts";

/** 默认等多久。长到够人走开一会儿，短到轮次不会挂一夜。 */
export const DEFAULT_APPROVAL_TIMEOUT_MS = 30 * 60 * 1000;
/** 本会话批准的有效期。会话本身更长，但授权不该无声地活过夜。 */
export const SESSION_GRANT_TTL_MS = 12 * 60 * 60 * 1000;

export interface ApprovalTurnContext {
session_id: string;
turn_id: string;
harness: string;
instance_id: string | null;
mission_id: string | null;
workspace_path: string | null;
}

export interface ApprovalHooks {
/** 条目落库/决定后通知 runtime 发事件（服务自己不碰事件表）。 */
onRequested?: (item: ApprovalItem) => void;
onDecided?: (item: ApprovalItem, outcome: string) => void;
/** 轮次进/出 waiting_approval。count 是这个轮次还挂着几条。 */
onWaitingChange?: (sessionId: string, turnId: string, waiting: boolean) => void;
}

interface ItemRow {
id: string;
kind: string;
status: string;
session_id: string | null;
turn_id: string | null;
harness: string | null;
instance_id: string | null;
mission_id: string | null;
action_kind: string | null;
tool_name: string | null;
summary: string;
detail_json: string;
action_hash: string;
scope_key: string | null;
risk: string;
supports_modify: number;
version: number;
created_at: string;
expires_at: string;
decided_at: string | null;
decision: string | null;
decided_by: string | null;
decision_reason: string | null;
consumed_at: string | null;
}

function toItem(row: ItemRow): ApprovalItem {
const { detail_json, supports_modify,...rest} = row;
let detail: Record<string, unknown>;
try {
const parsed: unknown = JSON.parse(detail_json);
detail = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
  ? (parsed as Record<string, unknown>)
  : { _raw_invalid: true };
} catch {
detail = { _corrupt_detail: true };
}
return {
...rest,
detail,
supports_modify: supports_modify === 1,
} as ApprovalItem;
}

/** 规范 JSON：键排序，哈希不依赖参数的书写顺序。 */
function canonical(value: unknown): string {
if (value === null || typeof value!== "object") return JSON.stringify(value)?? "null";
if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
const entries = Object.entries(value as Record<string, unknown>)
.filter(([, v]) => v!== undefined)
.sort(([a], [b]) => (a < b? -1: 1));
return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
}

export function actionHashOf(request: {
action_kind: string;
tool_name: string;
target?: string | null;
params: Record<string, unknown>;
}): string {
return createHash("sha256")
.update(canonical({ a: request.action_kind, t: request.tool_name, g: request.target ?? null, p: request.params}), "utf8")
.digest("hex");
}

/**
* 参数 → 给人看的脱敏摘要。和审计摘要的区别：命令和路径要看得全
* （看不全的审批是闭眼批准），文件内容这类长正文只记长度。
*/
export function approvalDetail(params: Record<string, unknown>): Record<string, unknown> {
const CONTENT_KEYS = new Set(["content", "new_string", "old_string", "text", "body", "data"]);
const walk = (value: unknown, key: string, depth: number): unknown => {
if (typeof value === "string") {
if (CONTENT_KEYS.has(key) && value.length > 200) return `<内容 ${value.length} 字符>`;
return redactText(value.length > 2000? `${value.slice(0, 2000)}…`: value);
}
if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
if (Array.isArray(value)) {
if (depth >= 3) return `<array:${value.length}>`;
return value.slice(0, 16).map((item) => walk(item, key, depth + 1));
}
if (value!== null && typeof value === "object") {
if (depth >= 3) return "<object>";
const out: Record<string, unknown> = {};
for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 32)) {
out[k] = walk(v, k, depth + 1);
}
return out;
}
return String(value);
};
return walk(params, "", 0) as Record<string, unknown>;
}

function insideWorkspace(workspace: string | null, target: string | null): boolean | null {
if (workspace === null || target === null ||!isAbsolute(target)) return null;
const rel = relative(resolve(workspace), resolve(target));
return rel === "" || (!rel.startsWith("..") &&!isAbsolute(rel));
}

const DESTRUCTIVE = /\b(rm\s+-[a-z]*r|rmdir|del\s+\/|format\s|mkfs|dd\s+if=|git\s+push\s+.*--force|git\s+reset\s+--hard|chmod\s+-R|chown\s+-R|sudo\b|curl[^|]*\|\s*(ba)?sh|wget[^|]*\|\s*(ba)?sh)/i;

/** 风险分级：给收件箱排序和批量处理用，不参与放行判定。 */
export function riskOf(
request: NativeApprovalRequest,
workspacePath: string | null,
): ApprovalRiskLevel {
const text = `${request.target?? ""} ${JSON.stringify(request.params).slice(0, 2000)}`;
if (request.action_kind === "command" && DESTRUCTIVE.test(text)) return "critical";
if (request.action_kind === "file_delete") return "high";
const inside = insideWorkspace(workspacePath, request.target);
if (request.action_kind === "file_write") return inside === false? "high": "medium";
if (request.action_kind === "command") return "high";
if (request.action_kind === "network") return "medium";
return "medium";
}

/**
* 本会话批准的作用域键。粒度是「这个工具对这个目标」：文件按目录、
* 命令按命令头（第一个词）、网络按域名。太粗等于永久放行，太细
* 等于没有本会话批准。critical 风险不给作用域键——毁灭性命令每次
* 都得人看一眼。
*/
export function scopeKeyOf(request: NativeApprovalRequest, risk: ApprovalRiskLevel): string | null {
if (risk === "critical" || request.target === null || request.target === "") return null;
if (request.action_kind === "command") {
const head = request.target.trim().split(/\s+/)[0]?? "";
return head === ""? null: `command:${head}`;
}
if (request.action_kind === "network") {
try {
return `network:${new URL(request.target).hostname}`;
} catch {
return null;
}
}
if (isAbsolute(request.target)) {
const dir = resolve(request.target, "..");
return `${request.action_kind}:${request.tool_name}:${dir}`;
}
return `${request.action_kind}:${request.tool_name}:${request.target}`;
}

/** 工具动作 → 使命策略的动作类别（S2-04 的契约位置：判定在执行路径上）。 */
function policyActionOf(kind: ApprovalActionKind): PolicyActionCategory {
switch (kind) {
case "network":
return "network_access";
case "file_delete":
return "data_delete";
case "file_write":
case "command":
case "tool":
case "other":
return "workspace_write";
}
}

interface Waiter {
resolve: (outcome: ApprovalOutcome) => void;
timer: ReturnType<typeof setTimeout>;
sessionId: string;
turnId: string;
}

export class ApprovalService {
private readonly waiters = new Map<string, Waiter>();
/** 修改条件要用的原文参数，只在内存里，决定或过期就删。 */
private readonly liveParams = new Map<string, Record<string, unknown>>();

constructor(
private readonly store: Store,
private readonly options: {
hooks?: ApprovalHooks;
now?: () => string;
timeoutMs?: number;
} = {},
) {}

private now(): string {
return this.options.now?.()?? new Date().toISOString();
}

private hooks(): ApprovalHooks {
return this.options.hooks?? {};
}

/** runtime 构造之后再把事件钩子接上（构造顺序：服务先于 runtime）。 */
attachHooks(hooks: ApprovalHooks): void {
this.options.hooks = {...this.options.hooks,...hooks};
}

/* ------------------------------------------------------------ 请求侧 */

/**
* 一次原生审批请求。顺序：使命策略硬判 → 本会话授权 → 进收件箱等
* 人。策略说 allow 也不直接放行工具动作——预设已经决定了这条要
* 问人，策略在这里只许收紧（deny），不许放松。
*/
async requestToolApproval(
context: ApprovalTurnContext,
request: NativeApprovalRequest,
): Promise<ApprovalOutcome> {
const now = this.now();
const timeoutMs = this.options.timeoutMs?? DEFAULT_APPROVAL_TIMEOUT_MS;
const risk = riskOf(request, context.workspace_path);
const scopeKey = scopeKeyOf(request, risk);
const item: ItemRow = {
id: randomUUID(),
kind: "tool_approval",
status: "pending",
session_id: context.session_id,
turn_id: context.turn_id,
harness: context.harness,
instance_id: context.instance_id,
mission_id: context.mission_id,
action_kind: request.action_kind,
tool_name: request.tool_name,
summary: redactText(request.summary).slice(0, 500),
detail_json: JSON.stringify(approvalDetail(request.params)),
action_hash: actionHashOf(request),
scope_key: scopeKey,
risk,
supports_modify: request.supports_modify? 1: 0,
version: 1,
created_at: now,
expires_at: new Date(Date.parse(now) + timeoutMs).toISOString(),
decided_at: null,
decision: null,
decided_by: null,
decision_reason: null,
consumed_at: null,
};
this.insert(item);

// 使命策略调用点（A7 第 3 条）：以前 evaluatePolicy 只有查询端点
// 和 DecisionService 在用，工具执行路径上没人问它。
const policyDeny = this.missionPolicyDeny(context, request);
if (policyDeny!== null) {
const decided = this.settle(item.id, {
status: "denied",
decision: "deny",
decided_by: "policy",
reason: policyDeny,
consumed: true,
});
this.hooks().onRequested?.(decided);
this.hooks().onDecided?.(decided, "policy_deny");
return { decision: "deny", item_id: item.id, reason: policyDeny, cause: "policy"};
}

if (scopeKey!== null && this.liveGrant(context.session_id, scopeKey)!== undefined) {
const decided = this.settle(item.id, {
status: "approved",
decision: "allow_session",
decided_by: "session_grant",
reason: `本会话已批准同类动作（${scopeKey}）`,
consumed: true,
});
this.hooks().onRequested?.(decided);
this.hooks().onDecided?.(decided, "allow_session");
return { decision: "allow_session", item_id: item.id};
}

this.liveParams.set(item.id, request.params);
this.hooks().onRequested?.(toItem(item));
this.hooks().onWaitingChange?.(context.session_id, context.turn_id, true);
return new Promise<ApprovalOutcome>((resolvePromise) => {
const timer = setTimeout(() => {
// 超时 = 拒绝。条目标 expired，之后谁来决定都报错。
this.waiters.delete(item.id);
this.liveParams.delete(item.id);
const row = this.get(item.id);
if (row!== undefined && row.status === "pending") {
const decided = this.settle(item.id, {
status: "expired",
decision: null,
decided_by: "timeout",
reason: "审批超时，没等到决定，按拒绝处理（沉默不等于同意）",
consumed: true,
});
this.hooks().onDecided?.(decided, "timeout");
}
this.maybeUnwait(context.session_id, context.turn_id);
resolvePromise({
decision: "deny",
item_id: item.id,
reason: "审批超时，NexusCore 按拒绝处理。用户没在时限内决定，这不是同意",
cause: "timeout",
});
}, timeoutMs);
timer.unref?.();
this.waiters.set(item.id, {
resolve: resolvePromise,
timer,
sessionId: context.session_id,
turnId: context.turn_id,
});
});
}

/** 使命会话的策略硬拒。查不到使命/策略就返回 null，不编判定。 */
private missionPolicyDeny(
context: ApprovalTurnContext,
request: NativeApprovalRequest,
): string | null {
if (context.mission_id === null) return null;
try {
const mission = this.store.getMission(context.mission_id);
if (mission === undefined) return null;
const verdict = evaluatePolicy(context.mission_id, latestPolicyConfig(this.store, mission), {
action: policyActionOf(request.action_kind),
actor: "agent",
} as never);
return verdict.decision === "deny"
? `使命策略拒绝：${verdict.reasons.join("；")}`
: null;
} catch {
return "使命策略评估异常，按拒绝处理（fail-closed）";
}
}

/** 轮次被取消/结束时收尾：还挂着的条目作废，promise 以拒绝解开。 */
cancelTurn(turnId: string, reason = "轮次已结束，审批作废"): number {
let count = 0;
const affected = new Set<string>();
for (const [id, waiter] of [...this.waiters]) {
if (waiter.turnId!== turnId) continue;
clearTimeout(waiter.timer);
this.waiters.delete(id);
this.liveParams.delete(id);
affected.add(waiter.sessionId);
const row = this.get(id);
if (row!== undefined && row.status === "pending") {
const decided = this.settle(id, {
status: "cancelled",
decision: null,
decided_by: "system",
reason,
consumed: true,
});
this.hooks().onDecided?.(decided, "cancelled");
count += 1;
}
waiter.resolve({ decision: "deny", item_id: id, reason, cause: "cancelled"});
}
for (const sessionId of affected) this.maybeUnwait(sessionId, turnId);
return count;
}

/** 启动恢复：上个进程挂着的审批，原生进程早没了，作废而不是复活。 */
recover(): number {
const rows = this.store.db
.prepare("SELECT * FROM approval_items WHERE status = 'pending' AND kind = 'tool_approval'")
.all() as unknown as ItemRow[];
for (const row of rows) {
this.settle(row.id, {
status: "cancelled",
decision: null,
decided_by: "system",
reason: "服务重启，等待审批的进程已经没了，这条作废（不会补执行）",
consumed: true,
});
}
return rows.length;
}

/* ------------------------------------------------------------ 决定侧 */

list(filter: { status?: string | undefined; kind?: string | undefined; session_id?: string | undefined; limit?: number | undefined } = {}): ApprovalItem[] {
this.expireStale();
const clauses: string[] = [];
const args: unknown[] = [];
if (filter.status) { clauses.push("status =?"); args.push(filter.status);}
if (filter.kind) { clauses.push("kind =?"); args.push(filter.kind);}
if (filter.session_id) { clauses.push("session_id =?"); args.push(filter.session_id);}
const where = clauses.length > 0? `WHERE ${clauses.join(" AND ")}`: "";
const rows = this.store.db
.prepare(`SELECT * FROM approval_items ${where} ORDER BY created_at DESC, rowid DESC LIMIT?`)
.all(...(args as never[]), filter.limit?? 100) as unknown as ItemRow[];
return rows.map(toItem);
}

getItem(id: string): ApprovalItem {
this.expireStale();
const row = this.get(id);
if (row === undefined) {
throw new HttpError(ERROR_CODES.APPROVAL_NOT_FOUND, loc("审批条目不存在", "That approval item doesn't exist"), loc("检查条目 id", "Check the item id"));
}
return toItem(row);
}

/**
* 用户决定一条。校验顺序就是安全语义：存在 → 还挂着（已决定/
* 已消费不可重放）→ 没过期 → 哈希和版本对得上（批的是看见的
* 那个动作）。过了才落库、消费、解开等待的 promise。
*/
decide(id: string, body: ApprovalDecideBody): ApprovalItem {
const row = this.get(id);
if (row === undefined) {
throw new HttpError(ERROR_CODES.APPROVAL_NOT_FOUND, loc("审批条目不存在", "That approval item doesn't exist"), loc("检查条目 id", "Check the item id"));
}
if (row.status === "expired") {
throw new HttpError(
ERROR_CODES.APPROVAL_EXPIRED,
loc("这条审批已经过期，不会执行", "This approval has expired and won't run"),
loc("模型已经收到拒绝；需要的话让它重新发起，你再看新的条目", "The model already received a rejection; if you still want it, have it ask again and look at the new item"),
{ id, expires_at: row.expires_at},
);
}
if (row.status!== "pending" || row.consumed_at!== null) {
throw new HttpError(
ERROR_CODES.APPROVAL_ALREADY_DECIDED,
loc(`这条审批已经${row.status === "cancelled"? "作废": "决定过了"}，不可重放`, `This approval is already ${row.status === "cancelled" ? "void" : "decided"} and can't be replayed`),
loc("批准只对那一次具体动作有效；新的动作会有新的条目", "An approval only covers that one specific action; a new action gets a new item"),
{ id, status: row.status},
);
}
if (Date.parse(row.expires_at) <= Date.parse(this.now())) {
// 定时器还没跑到也算过期：有效期看时钟，不看定时器运气。
const waiter = this.waiters.get(id);
if (waiter) {
clearTimeout(waiter.timer);
this.waiters.delete(id);
waiter.resolve({
decision: "deny",
item_id: id,
reason: "审批过期，NexusCore 按拒绝处理",
cause: "timeout",
});
this.maybeUnwait(waiter.sessionId, waiter.turnId);
}
this.liveParams.delete(id);
const decided = this.settle(id, {
status: "expired",
decision: null,
decided_by: "timeout",
reason: "决定到达时已经过期，按拒绝处理，不执行",
consumed: true,
});
this.hooks().onDecided?.(decided, "timeout");
throw new HttpError(
ERROR_CODES.APPROVAL_EXPIRED,
loc("这条审批已经过期，不会执行", "This approval has expired and won't run"),
loc("模型已经收到拒绝；需要的话让它重新发起", "The model already received a rejection; if you still want it, have it ask again"),
{ id, expires_at: row.expires_at},
);
}
if (body.action_hash!== row.action_hash || body.version!== row.version) {
throw new HttpError(
ERROR_CODES.APPROVAL_MISMATCH,
loc("动作哈希或版本对不上：你看见的条目和库里的不是同一份，拒绝执行", "The action hash or version doesn't match: the item you saw isn't the one in the database, so it won't run"),
loc("刷新收件箱，看清现在的动作和参数再决定", "Refresh the inbox, look at the current action and parameters, then decide"),
{ id, version: row.version},
);
}
if (body.decision === "allow_session" && row.scope_key === null) {
throw new HttpError(
ERROR_CODES.VALIDATION_INVALID_REQUEST,
loc("这条不许本会话批准（风险太高或目标不明确），只能批准一次或拒绝", "This one can't be approved for the session (the risk is too high or the target isn't clear); approve it once, or reject it"),
loc("选「批准一次」，下次同类动作还会再问你", "Pick “approve once”, and the next action of this kind will ask you again"),
{ id, risk: row.risk},
);
}
if (body.decision === "allow_modified") {
if (row.supports_modify!== 1) {
throw new HttpError(
ERROR_CODES.VALIDATION_INVALID_REQUEST,
loc("这条通道不支持修改条件后批准（原生进程只认批或拒）", "This channel doesn't support approving with modified conditions (the native process only understands approve or reject)"),
loc("拒绝并说明要改什么，让模型按新条件重新发起", "Reject it and say what needs to change, so the model asks again under the new conditions"),
{ id},
);
}
if (body.modified_input === undefined) {
throw new HttpError(
ERROR_CODES.VALIDATION_INVALID_REQUEST,
loc("allow_modified 需要 modified_input", "allow_modified needs modified_input"),
loc("把修改后的完整参数带上", "Include the complete modified parameters"),
{ id},
);
}
}

const approved = body.decision!== "deny";
const decided = this.settle(id, {
status: approved? "approved": "denied",
decision: body.decision,
decided_by: "user",
reason: body.reason?? null,
consumed: true,
});
if (body.decision === "allow_session" && row.scope_key!== null && row.session_id!== null) {
const now = this.now();
this.store.db
.prepare(
`INSERT INTO approval_session_grants (id, session_id, scope_key, granted_from_item_id, created_at, expires_at)
VALUES (?,?,?,?,?,?)
ON CONFLICT (session_id, scope_key) DO UPDATE SET expires_at = excluded.expires_at, granted_from_item_id = excluded.granted_from_item_id`,
)
.run(
randomUUID(),
row.session_id,
row.scope_key,
id,
now,
new Date(Date.parse(now) + SESSION_GRANT_TTL_MS).toISOString(),
);
}
this.liveParams.delete(id);
if (row.kind === "team_approval") this.syncTeamApproval(id, approved);
this.hooks().onDecided?.(decided, body.decision);

const waiter = this.waiters.get(id);
if (waiter) {
clearTimeout(waiter.timer);
this.waiters.delete(id);
waiter.resolve(
body.decision === "deny"
? {
decision: "deny",
item_id: id,
reason: body.reason?? "用户在 NexusCore 里拒绝了这个动作",
cause: "user",
}
: body.decision === "allow_modified"
? { decision: "allow_modified", item_id: id, modified_input: body.modified_input!}
: { decision: body.decision, item_id: id},
);
this.maybeUnwait(waiter.sessionId, waiter.turnId);
}
return decided;
}

/**
* 批量决定：只许低/中风险的批准（高风险逐条看），拒绝不限。
* 逐条带哈希和版本，逐条报结果——一条失败不连坐其余，也不许
* 用批量绕过任何一条的校验。
*/
decideBatch(
items: { id: string; decision: "allow_once" | "allow_session" | "deny"; action_hash: string; version: number; reason?: string | null | undefined }[],
): { id: string; ok: boolean; item?: ApprovalItem; error?: string}[] {
return items.map((entry) => {
try {
const row = this.get(entry.id);
if (row!== undefined && entry.decision!== "deny" && (row.risk === "high" || row.risk === "critical")) {
return { id: entry.id, ok: false, error: "高风险条目不进批量批准，逐条看清再批"};
}
return { id: entry.id, ok: true, item: this.decide(entry.id, entry)};
} catch (error) {
return { id: entry.id, ok: false, error: error instanceof Error? error.message: String(error)};
}
});
}

/** 会话删除连带清理（C9 的口径：授权和挂着的条目不留孤儿）。 */
deleteSessionApprovals(sessionId: string): void {
const affectedTurns = new Set<string>();
for (const [id, waiter] of [...this.waiters]) {
if (waiter.sessionId!== sessionId) continue;
clearTimeout(waiter.timer);
this.waiters.delete(id);
this.liveParams.delete(id);
affectedTurns.add(waiter.turnId);
const row = this.get(id);
if (row !== undefined && row.status === "pending") {
const decided = this.settle(id, {
status: "cancelled",
decision: null,
decided_by: "system",
reason: "会话已删除",
consumed: true,
});
this.hooks().onDecided?.(decided, "cancelled");
}
waiter.resolve({ decision: "deny", item_id: id, reason: "会话已删除", cause: "cancelled"});
}
for (const turnId of affectedTurns) this.maybeUnwait(sessionId, turnId);
this.store.db.prepare("DELETE FROM approval_session_grants WHERE session_id =?").run(sessionId);
this.store.db.prepare("DELETE FROM approval_items WHERE session_id =?").run(sessionId);
}

/* -------------------------------------------------------------- 内部 */

/** 这一轮现在挂在审批上没有（公共运行时暂停总时限用）。 */
isWaiting(turnId: string): boolean {
return [...this.waiters.values()].some((w) => w.turnId === turnId);
}

private maybeUnwait(sessionId: string, turnId: string): void {
const still = [...this.waiters.values()].some((w) => w.turnId === turnId);
if (!still) this.hooks().onWaitingChange?.(sessionId, turnId, false);
}

private liveGrant(sessionId: string, scopeKey: string): unknown {
const row = this.store.db
.prepare("SELECT * FROM approval_session_grants WHERE session_id =? AND scope_key =?")
.get(sessionId, scopeKey) as { expires_at: string} | undefined;
if (row === undefined) return undefined;
if (Date.parse(row.expires_at) <= Date.parse(this.now())) {
this.store.db
.prepare("DELETE FROM approval_session_grants WHERE session_id =? AND scope_key =?")
.run(sessionId, scopeKey);
return undefined;
}
return row;
}

/** 没人等着的 pending（比如定时器被清了）按时钟过期，列表不显示假待批。 */
private expireStale(): void {
const rows = this.store.db
.prepare("SELECT id FROM approval_items WHERE status = 'pending' AND expires_at <=? AND kind NOT IN ('mission_decision','budget_increase')")
.all(this.now()) as unknown as { id: string}[];
for (const { id} of rows) {
if (this.waiters.has(id)) continue; // 定时器会连 promise 一起收
const decided = this.settle(id, {
status: "expired",
decision: null,
decided_by: "timeout",
reason: "审批过期，按拒绝处理（沉默不等于同意）",
consumed: true,
});
this.syncTeamApproval(id, false);
this.hooks().onDecided?.(decided, "timeout");
}
}

/** 团队条目的执行记录在 team_approvals：拒绝/过期两边一起收，批准的执行归团队服务。 */
private syncTeamApproval(id: string, approved: boolean): void {
if (approved) return;
this.store.db
.prepare("UPDATE team_approvals SET status = 'rejected', resolved_at =? WHERE id =? AND status = 'pending'")
.run(this.now(), id);
}

private get(id: string): ItemRow | undefined {
return this.store.db.prepare("SELECT * FROM approval_items WHERE id =?").get(id) as
| ItemRow
| undefined;
}

private insert(row: ItemRow): void {
this.store.db
.prepare(
`INSERT INTO approval_items (id, kind, status, session_id, turn_id, harness, instance_id,
mission_id, action_kind, tool_name, summary, detail_json, action_hash, scope_key, risk,
supports_modify, version, created_at, expires_at, decided_at, decision, decided_by,
decision_reason, consumed_at)
VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
)
.run(
row.id, row.kind, row.status, row.session_id, row.turn_id, row.harness, row.instance_id,
row.mission_id, row.action_kind, row.tool_name, row.summary, row.detail_json,
row.action_hash, row.scope_key, row.risk, row.supports_modify, row.version,
row.created_at, row.expires_at, row.decided_at, row.decision, row.decided_by,
row.decision_reason, row.consumed_at,
);
}

private settle(
id: string,
outcome: {
status: string;
decision: string | null;
decided_by: string;
reason: string | null;
consumed: boolean;
},
): ApprovalItem {
const now = this.now();
this.store.db
.prepare(
`UPDATE approval_items SET status =?, decision =?, decided_by =?, decision_reason =?,
decided_at =?, consumed_at =?, version = version + 1 WHERE id =?`,
)
.run(outcome.status, outcome.decision, outcome.decided_by, outcome.reason, now, outcome.consumed? now: null, id);
return toItem(this.get(id)!);
}
}
