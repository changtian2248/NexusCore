/**
 * CT3 NexusMemory 契约：记忆作用域与授权（CT3_SPEC §2）。
 * 旧 `ct/memory.ts` 保持不变；本模块为权威。
 */
import { z } from "zod";

/** 作用域种类。 */
export const MEMORY_SCOPE_KINDS = ["user", "project", "team", "agent", "mission"] as const;

/**
 * 作用域访问策略。C7 把 "shared" 删了：它从头到尾没有授权语义
 * （authorize 根本不看它），种子用户作用域挂着它、普通会话却零作用域，
 * 正是 CT3 埋的坑。现在只有两档——owner_only（谁的 grant 都不算数）和
 * granted（自动绑定或显式授权给了 grant 才能碰）。旧库里的 shared 行
 * 由记忆库迁移 v5 一次性改成 granted；「种子作用域谁发 grant」的答案是
 * 服务端的作用域绑定器（见 memory/scope-binding.ts），不是策略字段。
 */
export const MEMORY_SCOPE_ACCESS_POLICIES = ["owner_only", "granted"] as const;

/**
 * 授权来源。auto = 服务端按会话事实（种类/工作区/团队成员/使命归属）对账
 * 出来的，事实变了就跟着增减；explicit = 用户（owner）亲手发的，跨 scope
 * 共享只走这条，对账永不碰它。同一 (scope, principal) 只有一行，explicit
 * 优先：用户亲手改过（哪怕是改成全拒），绑定器就不再覆盖。
 */
export const MEMORY_SCOPE_GRANT_ORIGINS = ["auto", "explicit"] as const;
export type MemoryScopeGrantOrigin = (typeof MEMORY_SCOPE_GRANT_ORIGINS)[number];

/** 作用域授权主体种类。 */
export const MEMORY_SCOPE_PRINCIPAL_KINDS = [
  "owner",
  "session",
  "agent",
  "team",
  "mission",
] as const;

/** 记忆作用域（视图）。 */
export const memoryScopeSchema = z
  .object({
    id: z.string(),
    kind: z.enum(MEMORY_SCOPE_KINDS),
    owner: z.string(),
    name: z.string(),
    access_policy: z.enum(MEMORY_SCOPE_ACCESS_POLICIES),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .strict();

export type MemoryScopeKind = (typeof MEMORY_SCOPE_KINDS)[number];
export type MemoryScopeAccessPolicy = (typeof MEMORY_SCOPE_ACCESS_POLICIES)[number];
export type MemoryScope = z.infer<typeof memoryScopeSchema>;

/** 创建作用域请求体。 */
export const createMemoryScopeBodySchema = z
  .object({
    kind: z.enum(MEMORY_SCOPE_KINDS),
    owner: z.string().min(1).max(120),
    name: z.string().min(1).max(120),
    access_policy: z.enum(MEMORY_SCOPE_ACCESS_POLICIES).optional(),
  })
  .strict();

export type CreateMemoryScopeBody = z.infer<typeof createMemoryScopeBodySchema>;

/** 作用域授权（视图）。 */
export const memoryScopeGrantSchema = z
  .object({
    id: z.string(),
    scope_id: z.string(),
    principal_kind: z.enum(MEMORY_SCOPE_PRINCIPAL_KINDS),
    principal_id: z.string(),
    can_read: z.boolean(),
    can_write: z.boolean(),
    can_forget: z.boolean(),
    // C7：授权来源；旧行/旧夹具缺省按 explicit 理解（迁移 v5 的默认值也是它）。
    origin: z.enum(MEMORY_SCOPE_GRANT_ORIGINS).optional(),
    created_at: z.string(),
  })
  .strict();

export type MemoryScopeGrant = z.infer<typeof memoryScopeGrantSchema>;

/**
 * C7 会话作用域绑定（服务端对账结果的只读视图）。
 * 这是给界面和工具桥看的事实陈述，不是凭据：工具调用时服务端每次按
 * session_id 重新对账，模型拿着这份 JSON 也扩不了权。
 */
export const sessionMemoryBindingSchema = z
  .object({
    session_id: z.string(),
    kind: z.string(),
    mission_id: z.string().nullable(),
    team_id: z.string().nullable(),
    member_id: z.string().nullable(),
    agent_id: z.string().nullable(),
    project_id: z.string().nullable(),
    /** 自动绑定给的作用域（不含用户显式授权的跨 scope 共享）。 */
    scopes: z.array(
      z
        .object({
          scope_id: z.string(),
          kind: z.enum(MEMORY_SCOPE_KINDS),
          can_read: z.boolean(),
          can_write: z.boolean(),
          can_forget: z.boolean(),
          /** 为什么绑上：user_default / workspace_project / team_member / member_private / mission / mission_lead_team 等。 */
          reason: z.string(),
        })
        .strict(),
    ),
    /** 自动提取的落点；internal 会话为 null（不提取）。 */
    extraction_scope_id: z.string().nullable(),
  })
  .strict();
export type SessionMemoryBinding = z.infer<typeof sessionMemoryBindingSchema>;

/**
 * C7 把一个工作区（比如同一仓库的另一个 Git Worktree）显式关联到已有项目。
 * project_id 是稳定 UUID，不是路径；给了 scope_id 就从作用域反查项目。
 * 二选一必填。关联后该工作区的会话对账时就绑到这个项目的作用域。
 */
export const linkWorkspaceProjectBodySchema = z
  .object({
    workspace_path: z.string().min(1).max(1024),
    project_id: z.string().min(1).max(120).optional(),
    scope_id: z.string().min(1).max(120).optional(),
  })
  .strict()
  .refine((v) => (v.project_id === undefined) !== (v.scope_id === undefined), {
    message: "project_id 和 scope_id 二选一",
  });
export type LinkWorkspaceProjectBody = z.infer<typeof linkWorkspaceProjectBodySchema>;

export const workspaceProjectSchema = z
  .object({
    project_id: z.string(),
    scope_id: z.string(),
    workspace_path: z.string(),
    /** auto = 首次见到该工作区时服务端建的；git_common_dir = 同仓库 worktree 自动认亲；explicit = 用户亲手关联。 */
    origin: z.enum(["auto", "git_common_dir", "explicit"]),
  })
  .strict();
export type WorkspaceProject = z.infer<typeof workspaceProjectSchema>;

/** 授权请求体（默认只读）。 */
export const grantMemoryScopeBodySchema = z
  .object({
    principal_kind: z.enum(MEMORY_SCOPE_PRINCIPAL_KINDS),
    principal_id: z.string().min(1).max(120),
    can_read: z.boolean().default(true),
    can_write: z.boolean().default(false),
    can_forget: z.boolean().default(false),
  })
  .strict();

export type GrantMemoryScopeBody = z.infer<typeof grantMemoryScopeBodySchema>;
