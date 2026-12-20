/**
 * A9 发送前秘密扫描的调用点（NEW-020）。扫描规则的完整版归安全分册
 * （C5：规则可调、误报可放行并记住、拦下来问的交互），A9 保证的是
 * 每条运行路径都过这一道，而且命中不无声。
 *
 * 现在的行为是提醒不拦截，原因写清楚：没有「拦下来问」的界面之前，
 * 硬拦等于用户真想把 Key 交给 agent 干活时完全没路。提醒里只有
 * 命中类型和文件名，秘密的值本身永远不进事件和日志。
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";

const PROMPT_PATTERNS: readonly [string, RegExp][] = [
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["sk-key", /\bsk-(?:ant-|proj-|live-)?[A-Za-z0-9_-]{16,}\b/],
  ["github-token", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b|\bgithub_pat_[A-Za-z0-9_]{16,}\b/],
  ["google-api-key", /\bAIza[0-9A-Za-z_-]{20,}\b/],
  ["aws-key-id", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["bearer", /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i],
  ["jwt", /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/],
  ["nexuscore-credential", /\bnx[st]_[0-9a-fA-F]{16,}\b/],
];

const EXPOSED_NAMES = new Set([
  ".env",
  ".env.local",
  "credentials.json",
  ".credentials.json",
  "auth.json",
  "id_rsa",
  "id_ed25519",
  ".npmrc",
  ".netrc",
]);

export interface SecretScanResult {
  /** prompt 里命中的秘密类型（只有类型，没有值）。 */
  prompt_kinds: string[];
  /** 工作区顶层暴露的凭据文件名（只看名字，不读内容）。 */
  workspace_files: string[];
}

export function preRunSecretScan(prompt: string, workspacePath: string | null): SecretScanResult {
  const promptKinds = PROMPT_PATTERNS.filter(([, re]) => re.test(prompt)).map(([kind]) => kind);
  const workspaceFiles: string[] = [];
  if (workspacePath) {
    // 只扫顶层和常见子目录的名字，深度遍历大仓库会把每轮发送拖慢；
    // 完整暴露面扫描归 C5。
    for (const dir of [workspacePath, join(workspacePath, ".ssh"), join(workspacePath, ".aws")]) {
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (EXPOSED_NAMES.has(entry) || /\.(?:pem|key|p12)$/i.test(entry)) {
          workspaceFiles.push(dir === workspacePath ? entry : `${dir.slice(workspacePath.length + 1)}/${entry}`);
        }
      }
    }
  }
  return { prompt_kinds: promptKinds, workspace_files: workspaceFiles.slice(0, 20) };
}

export function secretScanWarning(result: SecretScanResult): string | null {
  const parts: string[] = [];
  if (result.prompt_kinds.length > 0) {
    parts.push(`这条消息里有疑似秘密（${result.prompt_kinds.join("、")}），它会发给上游模型`);
  }
  if (result.workspace_files.length > 0) {
    parts.push(`工作区里有凭据文件 agent 能读到：${result.workspace_files.join("、")}`);
  }
  return parts.length > 0 ? `${parts.join("；")}。不是你本意的话先取消这一轮` : null;
}
