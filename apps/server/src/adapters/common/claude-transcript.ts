import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Claude 家族的原生会话续接：按 transcript 文件路径续，不裸传 ID。
 *
 * 2026-12-21 黑盒定性的根因（docs/evidence/stage5-claude/）：两家都把
 * 会话写在 `<CLAUDE_CONFIG_DIR>/projects/<cwd slug>/<id>.jsonl`，但
 * 查找范围不一样。官方 Claude Code 2.1.353 按 ID 会跨项目找（官方
 * 文档也这么写，重复副本时报 not-found）；cc-haha v0.9.6 只看当前
 * cwd 对应的那个项目目录，换个目录续接就报
 * `No conversation found with session ID`，哪怕文件好好地在隔壁。
 *
 * 这正是团队真测里阿乙总续不上的原因：阿乙是唯一被派了任务的成员，
 * 任务隔离把它的会话工作区切进隔离目录、收尾再切回主工作区，
 * 之后的唤醒轮次就在主工作区里找一个写在隔离区 slug 下的会话。
 * lead 和阿甲没进过隔离区，所以全程正常。靠降级交接绕过去不是修复；
 * 按路径续接两家都黑盒验过能跨 cwd 成功。
 *
 * 这里只列受管配置目录里 `projects/*\/<id>.jsonl` 的文件名和 mtime，
 * 不读 transcript 内容（格式是内部的，官方明说别拿它建工具）。
 * 多个副本时（按路径续接会在新 cwd 下留一份）优先当前 cwd 的，
 * 否则取 mtime 最新的那份。找不到就返回 null，调用方裸传 ID，
 * 让工具自己报它那句真错误。
 */
export function cwdSlug(cwd: string): string {
  // 官方文档的说法：路径里非字母数字全换成 -。黑盒里看到的目录名对得上。
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

const SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export function locateTranscript(
  configDir: string | null | undefined,
  sessionId: string | null | undefined,
  cwd: string,
): string | null {
  if (!configDir || !sessionId || !SESSION_ID_RE.test(sessionId)) return null;
  // sessionId 已过白名单（没有分隔符），拼文件名不会逃出 projects/。
  const projects = join(configDir, "projects");
  let entries: string[];
  try {
    entries = readdirSync(projects);
  } catch {
    return null;
  }
  const file = `${sessionId}.jsonl`;
  const slug = cwdSlug(cwd);
  const found: { path: string; mtimeMs: number; current: boolean }[] = [];
  for (const entry of entries) {
    const path = join(projects, entry, file);
    try {
      const stat = statSync(path);
      if (stat.isFile()) found.push({ path, mtimeMs: stat.mtimeMs, current: entry === slug });
    } catch {
      // 这个项目目录里没有这份会话，正常
    }
  }
  if (found.length === 0) return null;
  found.sort((a, b) => Number(b.current) - Number(a.current) || b.mtimeMs - a.mtimeMs);
  return found[0]!.path;
}

/** 续接参数：找得到 transcript 就传路径，找不到原样传 ID。 */
export function resumeArg(
  configDir: string | null | undefined,
  sessionId: string,
  cwd: string,
): string {
  return locateTranscript(configDir, sessionId, cwd) ?? sessionId;
}

/**
 * result 帧的错误文本。续接失败那类错误 `result` 字段是空的，真话在
 * `errors[]` 里（`No conversation found with session ID: ...`）。
 * 以前只读 result，用户看到的永远是「cc-haha 返回错误」，
 * 诊断信息在适配器这一层就被扔了。
 */
export function resultErrorText(record: Record<string, unknown>, fallback: string): string {
  if (typeof record["result"] === "string" && record["result"].trim() !== "") return record["result"];
  const errors = record["errors"];
  if (Array.isArray(errors)) {
    const parts = errors.filter((e): e is string => typeof e === "string" && e.trim() !== "");
    if (parts.length > 0) return parts.join("；");
  }
  return fallback;
}
