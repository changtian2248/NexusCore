import { arg, opt, type CommandDef } from "./types.js";

/**
 * 第七阶段可靠性线：离线数据库工具、诊断、执行策略、使命覆盖项。
 *
 * db 三条是本地命令，这点最要紧：服务端因为库损坏起不来时，
 * 要人先把服务端拉起来才能修库，等于没工具。
 */
export const RELIABILITY_COMMANDS: CommandDef[] = [
  { path: ["db", "check"], local: true, handler: "db-check",
    summary: { zh: "离线看主库和记忆库：版本、完整性、外键问题、迁移快照。服务端起不来时也能用", en: "Inspect the main and memory databases offline: version, integrity, foreign-key problems, migration snapshots. Works when the server won't start" },
    example: "nexuscore db check" },
  { path: ["db", "snapshots"], local: true, handler: "db-snapshots",
    summary: { zh: "迁移前快照清单（每库留五份），含快照时的结构版本", en: "Pre-migration snapshots (five kept per database), with the schema version at snapshot time" },
    example: "nexuscore db snapshots" },
  { path: ["db", "restore-snapshot"], local: true, handler: "db-restore-snapshot",
    args: [arg("snapshot", "快照文件名或路径（db snapshots 里列的）", "Snapshot file name or path")],
    options: [opt("database", "main 或 memory，缺省按快照名认", "main or memory; inferred from the name by default", { choices: ["main", "memory"] })],
    summary: { zh: "把库回退到一份迁移快照。当前库改名保留不删，服务端在跑时拒绝", en: "Roll a database back to a migration snapshot. The current database is kept under a new name, and this refuses while the server runs" },
    detail: { zh: "回退前先验快照完整性；快照本身也保留，回退错了还能再选。这是降级和坏库的正路，别手动改库文件。", en: "The snapshot's integrity is checked first, and the snapshot itself stays put, so a wrong choice can be redone. This is the proper path for downgrades and corrupt databases — don't hand-edit the files." },
    confirm: { zh: "当前库会被改名保留，服务端下次启动用的是快照里的状态。", en: "The current database is kept under a new name; the next start uses the snapshot's state." },
    example: "nexuscore db restore-snapshot nexuscore.db.v18.2026-12-21T00-00-00-000Z.pre-migration.sqlite3 --yes" },

  { path: ["diagnostics", "show"], method: "GET", route: "/api/v1/diagnostics",
    options: [opt("full", "1 跑完整 integrity_check（大库慢）", "1 for the full integrity check", { query: true })],
    summary: { zh: "后台为什么没干活，一处看全：库健康、崩溃留下的 unknown、在跑的、worker 异常", en: "Why the background isn't working, in one place: database health, crash leftovers, what's running, worker errors" },
    example: "nexuscore diagnostics show" },
  { path: ["diagnostics", "export"], method: "POST", route: "/api/v1/diagnostics/export",
    summary: { zh: "导出脱敏诊断包。只含 id 和健康状态，没有会话正文、记忆或凭据", en: "Export a redacted diagnostics bundle. Ids and health only — no session text, memory, or credentials" },
    example: "nexuscore diagnostics export" },

  { path: ["security", "execution-policy"], method: "GET", route: "/api/v1/security/execution-policy",
    summary: { zh: "执行策略：外部配置写入、安装、备份恢复、扩展启用、清理、导出、注册项目、上传附件，各自允许/要确认/关掉", en: "Execution policy: external configuration, installs, backup restores, extension enabling, cleanup, export, project registration, and attachment upload — allow, confirm, or deny each" },
    example: "nexuscore security execution-policy" },
  { path: ["security", "execution-policy-set"], method: "PUT", route: "/api/v1/security/execution-policy",
    options: [opt("actions", "JSON，如 {\"tool_install\":\"confirm\",\"data_export\":\"confirm\"}", "JSON, e.g. {\"tool_install\":\"confirm\",\"data_export\":\"confirm\"}", { type: "json", required: true })],
    summary: { zh: "收紧或放开执行策略（支持外部配置/安装/恢复/扩展/清理/导出/项目注册/附件上传）。关掉的动作自动路径也过不去", en: "Tighten or loosen the execution policy (external config, install, restore, extension, cleanup, export, project register, attachment upload). A denied action stops automatic paths too" },
    example: "nexuscore security execution-policy-set --actions '{\"backup_restore\":\"confirm\",\"tool_install\":\"deny\"}'" },

  { path: ["security", "sandbox"], method: "GET", route: "/api/v1/security/sandbox",
    summary: { zh: "探测本机 OS 级进程沙箱能力（Linux bubblewrap：file_view / clean_profile / network / pid）", en: "Probe OS-level process sandbox support (Linux bubblewrap: file_view / clean_profile / network / pid)" },
    example: "nexuscore security sandbox" },
  { path: ["security", "sandbox-verify"], method: "POST", route: "/api/v1/security/sandbox/verify",
    summary: { zh: "执行内核级金丝雀验证（宿主数据目录不可见、只读工作区拒写、空 clean_profile HOME、断网）", en: "Run kernel-level canary checks (host dataDir hidden, read-only workspace, clean_profile HOME, unshared network)" },
    example: "nexuscore security sandbox-verify" },

  { path: ["mission", "policy"], method: "GET", route: "/api/v1/missions/{id}/policy", args: [arg("id", "使命 id", "Mission id")],
    summary: { zh: "使命策略：预设三件套、逐动作覆盖项和修订历史", en: "Mission policy: the presets, per-action overrides, and revision history" },
    example: "nexuscore mission policy <id>" },
  { path: ["mission", "policy-overrides"], method: "PUT", route: "/api/v1/missions/{id}/policy/overrides", args: [arg("id", "使命 id", "Mission id")],
    options: [opt("overrides", "JSON，如 {\"memory_write\":\"deny\",\"task_create\":null}。null 清掉一条回预设", "JSON; null clears an entry back to the preset", { type: "json", required: true })],
    summary: { zh: "逐动作细调使命策略。永远要审批的动作设不了 allow，契约那层就挡", en: "Tune mission policy per action. Always-approval actions can't be set to allow; the contract refuses" },
    example: "nexuscore mission policy-overrides <id> --overrides '{\"memory_write\":\"requires_approval\"}'" },
];
