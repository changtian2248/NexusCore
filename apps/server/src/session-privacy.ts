/**
 * C9 会话级隐私操作：删除预览/执行、会话内记住与忘记。
 *
 * 删除跨两个库（主库的会话/回合/事件/凭据，记忆库的来源引用/job payload/授权），
 * 所以单拎一个服务把顺序和口径定死：先预览扫一遍，执行时用同一套扫描，
 * 免得预览说删 3 条、真删 5 条。
 */
import {
  ERROR_CODES,
  sessionMemoryAccess,
  type DeleteSessionBody,
  type MemoryForgetResult,
  type SessionDeletionPreview,
  type SessionDeletionResult,
  type SessionForgetBody,
  type SessionRememberBody,
  type UpsertEntryResult,
} from "@nexuscore/contracts";
import type { Store } from "./db.js";
import { HttpError } from "./errors.js";
import type { MemoryService } from "./memory/service.js";
import type { SessionRuntime } from "./runtime.js";
import type { ToolBridgeService } from "./tool-bridge/service.js";
import { deleteAttachmentFiles } from "./work/input.js";
import { loc } from "@nexuscore/contracts";

export class SessionPrivacyService {
  constructor(
    private readonly store: Store,
    private readonly memory: MemoryService,
    private readonly runtime: SessionRuntime,
    /** A8：轮次凭据和注入状态在桥自己的表里，删除时一并清。 */
    private readonly toolBridge?: ToolBridgeService,
  ) {}

  private requireSession(id: string) {
    const row = this.store.getSession(id);
    if (row === undefined) {
      throw new HttpError(ERROR_CODES.SESSION_NOT_FOUND, loc("会话不存在", "Session doesn't exist"), loc("检查会话 id", "Check the session id"));
    }
    return row;
  }

  /** 删除前预览：会连带清什么、为什么现在不能删、删完还留什么，全说清。 */
  deletionPreview(sessionId: string): SessionDeletionPreview {
    const session = this.requireSession(sessionId);
    const settings = this.memory.getSessionMemorySettings(sessionId);
    const main = this.store.sessionDeletionCounts(sessionId);
    const plan = this.memory.planSessionMemoryDeletion(
      sessionId,
      this.store.sessionTurnIds(sessionId),
    );
    const blockers = this.store.sessionDeletionBlockers(sessionId);
    if (this.runtime.isSessionBusy(sessionId) && !blockers.some((b) => b.includes("在跑"))) {
      blockers.push("会话还有回合在跑，先停掉再删");
    }
    return {
      session_id: sessionId,
      title: session.title,
      private: settings.private,
      mode: settings.mode,
      counts: {
        turns: main.turns,
        events: main.events,
        memory_source_refs: plan.entryIds.length,
        memory_jobs: plan.jobIds.length,
        credentials: main.credentials + (this.toolBridge?.store.countCredentials(sessionId) ?? 0),
        scope_grants: plan.grantCount,
      },
      blockers,
      retained: [
        "记忆访问审计只剩会话 id 和动作记录，不含任何对话内容",
        "工具调用审计同样保留（只有 id、工具名和脱敏参数摘要），轮次凭据本身会被删掉",
        "已经导出的备份文件不会被追溯修改，旧备份里可能还有这个会话",
        "Harness 自己目录里的原生历史不在 NexusCore 管辖内，这里删不掉",
        ...(plan.entryIds.length > 0
          ? ["默认只摘掉记忆条目的来源引用，条目本身留下；要连条目一起删就勾选「连派生记忆一起删」"]
          : []),
      ],
    };
  }

  /**
   * 真删。顺序有讲究：先清记忆半边（它还要读回合 id 找来源引用），
   * 再删主库本体。任一步抛错都不会出现「会话没了但 payload 还留着原文」。
   */
  deleteSession(sessionId: string, body: DeleteSessionBody): SessionDeletionResult {
    const preview = this.deletionPreview(sessionId);
    if (preview.blockers.length > 0) {
      throw new HttpError(
        ERROR_CODES.SESSION_BUSY,
        loc("这个会话现在不能删", "This session can't be deleted right now"),
        preview.blockers.join("；"),
        { blockers: preview.blockers },
      );
    }
    const memoryResult = this.memory.deleteSessionMemoryData(
      sessionId,
      this.store.sessionTurnIds(sessionId),
      { deleteDerived: body.delete_derived_memories },
    );
    this.toolBridge?.store.deleteSession(sessionId);
    // A7：审批条目和本会话授权不留孤儿。
    this.runtime.approvals.deleteSessionApprovals(sessionId);
    this.store.deleteSessionData(sessionId);
    // D2：附件和 diff 的磁盘文件跟着走，行删了文件还躺着不算真删。
    deleteAttachmentFiles(this.store, sessionId);
    return {
      session_id: sessionId,
      deleted: true,
      counts: {
        ...preview.counts,
        memory_source_refs: memoryResult.sourceRefs,
        memory_jobs: memoryResult.jobs,
        scope_grants: memoryResult.grants,
      },
      derived_memories_deleted: memoryResult.derivedDeleted,
    };
  }

  /**
   * 会话内「记住」。作用域/类型不给就按 C7 绑定推断（使命>团队>项目>用户）。
   * 关了写入的模式直接拒——用户在记忆条里选了不生成，
   * 转头又能从同一条工具条写进去，那个开关就又是假的了。
   */
  remember(sessionId: string, body: SessionRememberBody): UpsertEntryResult {
    const session = this.requireSession(sessionId);
    const settings = this.memory.getSessionMemorySettings(sessionId);
    if (!sessionMemoryAccess(settings.mode).write) {
      throw new HttpError(
        ERROR_CODES.MEMORY_ACCESS_DENIED,
        loc(`本会话记忆模式（${settings.mode}）不允许写入记忆`, `This session's memory mode (${settings.mode}) doesn't allow writing memory`),
        loc("先在会话记忆条里恢复默认或「本次不读取」，再记住这条", "Restore the default or “don't read this time” in the session memory strip first, then remember this"),
        { session_memory_mode: settings.mode },
      );
    }
    // C7：不给作用域就按绑定推断（使命>团队>项目>用户，和自动提取同口径）。
    // 给了作用域也要在绑定或显式授权范围内——这是用户本人在桌面端点的，
    // 但「在这个会话里记住」不该变成往任意作用域塞东西的后门，
    // 跨 scope 的事去记忆管理里做，那里看得见自己在干什么。
    void session;
    const binding = this.memory.bindingForSession(sessionId);
    const scopeId = body.scope_id ?? binding?.extraction_scope_id ?? "scope_user_default";
    if (binding !== null) {
      const grant = this.memory.store.getScopeGrant(scopeId, "session", sessionId);
      if (binding.kind === "internal" || Number(grant?.can_write ?? 0) !== 1) {
        throw new HttpError(
          ERROR_CODES.MEMORY_ACCESS_DENIED,
          loc("这个会话没绑上该记忆作用域", "This session isn't bound to that memory scope"),
          loc("在会话里只能记到它自己的作用域；跨作用域的条目去记忆管理里建", "Inside a session you can only remember into its own scopes; create cross-scope entries in memory management"),
          { scope_id: scopeId },
        );
      }
    }
    const type = body.type ?? (scopeId === "scope_user_default" ? "user" : "project");
    return this.memory.upsertEntry(
      { kind: "owner" },
      {
        scope_id: scopeId,
        type,
        title: body.title,
        summary: body.content.replace(/\s+/g, " ").trim().slice(0, 200),
        body_md: body.content,
        tags: body.tags ?? ["session-remember"],
        // 来源由服务端写，客户端说了不算——删除会话时靠它找派生条目。
        source_refs: [`session:${sessionId}`],
        ...(body.idempotency_key !== undefined
          ? { idempotency_key: body.idempotency_key }
          : {}),
        change_reason: "会话内显式记住",
      },
    );
  }

  /**
   * 会话内「忘记」。这是用户本人在桌面端的操作，任何模式下都放行——
   * 关了记忆的会话里用户想删掉一条旧记忆，没道理被自己的开关挡住。
   * 模型那条通道（invokeTool）该拒还是拒，两件事。
   */
  forget(sessionId: string, body: SessionForgetBody): MemoryForgetResult {
    this.requireSession(sessionId);
    return this.memory.forget({ kind: "owner" }, body.scope_id, body.entry_id, {
      reason: body.reason,
      mode: body.mode,
    });
  }
}
