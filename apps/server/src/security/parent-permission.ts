/**
 * C2 父子权限：子代理/成员的权限不许超过派生它的会话（S3 §6）。
 *
 * 真洞是这样的：只读 lead 用工具或使命计划建成员，以前只有「完全
 * 放行」才进审批——给成员 workspace 就直接建出来了，只读会话等于
 * 绕个弯拿到了能写工作区的手。成员的工作区路径也没人拦，能指
 * 任意目录。这里把等级和路径一起判，工具 spawn 和使命计划共用。
 *
 * 等级是保守排序：只读 < 每个动作都问 < 工作区内自动 < 完全放行。
 * 「都问」理论上什么都能干，但每步有人批；子会话换成「工作区内
 * 自动」等于把人从回路里拿掉，所以算提权。认不出的原生档位按
 * 工作区档算，不往低里猜。
 *
 * 路径：成员工作区在父会话/团队工作区之内才免批；指到别处（哪怕
 * 是正当的第二个项目）进审批让用户看一眼。凭据目录和 NexusCore
 * 数据目录不进审批、直接拒——那种路径没有正当用途，批了也是事故。
 */
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export type PermissionLevel = 0 | 1 | 2 | 3;

const LEVELS: Record<string, PermissionLevel> = {
  read_only: 0, "read-only": 0, plan: 0,
  ask: 1, default: 1, manual: 1, smart: 1,
  workspace: 2, "workspace-write": 2, acceptEdits: 2, dontAsk: 2, auto: 2, off: 2,
  full_access: 3, bypassPermissions: 3, "danger-full-access": 3, full: 3,
};

/** null = 没指定，运行时落到默认预设 workspace，所以按 2 算。 */
export function permissionLevel(mode: string | null | undefined): PermissionLevel {
  if (mode === null || mode === undefined || mode === "") return 2;
  return LEVELS[mode] ?? 2;
}

export const PERMISSION_LEVEL_NAMES: Record<PermissionLevel, string> = {
  0: "只读", 1: "每个动作都问", 2: "工作区内自动", 3: "完全放行",
};

/** 解析真实路径：目标不存在时沿祖先向上找最近存在的目录做 realpath，堵住软链绕过。 */
function canonicalizePath(target: string): string {
  let current = resolve(target);
  const tail: string[] = [];
  for (;;) {
    if (existsSync(current)) {
      try {
        return join(realpathSync(current), ...tail.reverse());
      } catch {
        break;
      }
    }
    const parent = dirname(current);
    if (parent === current) break;
    tail.push(basename(current));
    current = parent;
  }
  return resolve(target);
}

export function isWithin(root: string, target: string): boolean {
  const rel = relative(canonicalizePath(root), canonicalizePath(target));
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

export interface ChildPermissionVerdict {
  /** allow 直接建；approval 进收件箱；deny 直接拒。 */
  action: "allow" | "approval" | "deny";
  reasons: string[];
}

export function evaluateChildPermission(input: {
  parentMode: string | null | undefined;
  childMode: string | null | undefined;
  /** 成员显式指定的工作区；没指定就继承，不用判。 */
  childWorkspace?: string | null | undefined;
  /** 免批的工作区根（父会话工作区、团队工作区）。 */
  allowedRoots: readonly (string | null | undefined)[];
  /** NexusCore 数据目录等硬禁根。 */
  forbiddenRoots?: readonly (string | null | undefined)[];
}): ChildPermissionVerdict {
  const reasons: string[] = [];
  const parent = permissionLevel(input.parentMode);
  const child = permissionLevel(input.childMode);
  let action: ChildPermissionVerdict["action"] = "allow";

  if (child > parent) {
    action = "approval";
    reasons.push(
      `成员权限（${PERMISSION_LEVEL_NAMES[child]}）超过了派生它的会话（${PERMISSION_LEVEL_NAMES[parent]}）——只读会话不能绕个弯建出能写的手`,
    );
  }
  if (child === 3) {
    // 完全放行永远要用户显式确认，父会话自己是完全放行也不例外：
    // 用户批的是那个会话，不是它以后建的每一个成员。
    action = "approval";
    reasons.push("成员要完全放行：它能写任何文件、跑任何命令，NexusCore 不会逐个问你");
  }

  const workspace = input.childWorkspace;
  if (workspace) {
    const resolvedWorkspace = canonicalizePath(workspace);
    const forbidden = [
      join(homedir(), ".ssh"), join(homedir(), ".aws"), join(homedir(), ".gnupg"),
      ...(input.forbiddenRoots ?? []).filter((r): r is string => Boolean(r)),
    ];
    // 既拦「指向禁区内」，也拦「指向包含禁区的父目录」（如 / 或 $HOME）。
    const hit = forbidden.find((root) => isWithin(root, resolvedWorkspace) || isWithin(resolvedWorkspace, root))
      // 谁的 home 都一样：路径里有 .ssh/.aws/.gnupg 段就拒，不只认当前用户。
      ?? (resolvedWorkspace.split(sep).some((seg) => seg === ".ssh" || seg === ".aws" || seg === ".gnupg") ? workspace : undefined);
    if (hit !== undefined) {
      return { action: "deny", reasons: [`成员工作区指到了凭据/数据目录（${workspace}），这种路径没有正当用途，直接拒`] };
    }
    const roots = input.allowedRoots.filter((r): r is string => Boolean(r));
    if (roots.length > 0 && !roots.some((root) => isWithin(root, resolvedWorkspace))) {
      action = "approval";
      reasons.push(`成员工作区（${workspace}）在父会话/团队工作区之外——可能是正当的第二个项目，但得你看一眼`);
    }
    if (roots.length === 0) {
      action = "approval";
      reasons.push(`父会话没有工作区，成员却指定了工作区（${workspace}），得你确认这个目录能给它`);
    }
  }
  return { action, reasons };
}
