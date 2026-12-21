/**
 * C5 发送前秘密扫描（NEW-020，A9 先接了调用点，这包补拦截语义）。
 *
 * 口径按任务书：用户自己发的 prompt 命中疑似秘密，先拦下来问——
 * 不是硬禁，用户明确放行就走，误报可以记住（只存 sha256 指纹，
 * 值本身永不落库）。内部生成的提示词（团队唤醒、使命周期、记忆
 * 自动化）没人在旁边应答，命中就脱敏后再发：秘密不该借自动化
 * 的手再转一遍，卡死整个团队也不是对的。
 *
 * 工作区暴露面以前只扫顶层，现在有界深扫（深度 4、跳过
 * node_modules/.git 之类、条目封顶），只看名字不读内容。明说
 * 边界：同用户进程没有操作系统沙箱，「默认排除在成员可读范围外」
 * 现在做不到真排除，所以是醒目提醒加事件脱敏兜底，不假装隔离。
 */
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const PROMPT_PATTERNS: readonly [string, RegExp][] = [
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g],
  ["sk-key", /\bsk-(?:ant-|proj-|live-)?[A-Za-z0-9_-]{16,}\b/g],
  ["github-token", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b|\bgithub_pat_[A-Za-z0-9_]{16,}\b/g],
  ["google-api-key", /\bAIza[0-9A-Za-z_-]{20,}\b/g],
  ["aws-key-id", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ["bearer", /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi],
  ["jwt", /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g],
  ["nexuscore-credential", /\bnx[stu]_[0-9a-fA-F]{16,}\b/g],
  // 键名+值形态：API_KEY=... 这类不带已知前缀的也算。值太短或明显
  // 是占位符的不拦，免得正常讨论配置就被弹窗烦死。
  ["sensitive-kv", /\b[A-Za-z0-9_-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|private[_-]?key)[A-Za-z0-9_-]*\s*[:=]\s*["']?(?!(?:none|missing|undefined|null|env|oauth|file|default|present|disabled|enabled|xxx+|\.\.\.|<|your[_-]|example|placeholder|changeme|redacted)\b)[^\s"';,}]{12,}/gi],
];

const EXPOSED_NAMES = new Set([
  ".env", ".env.local", ".env.production", "credentials.json", ".credentials.json",
  "auth.json", "id_rsa", "id_ed25519", "id_ecdsa", ".npmrc", ".netrc", ".pypirc",
  "service-account.json", "secrets.json", "secrets.yaml", "secrets.yml",
]);

const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "target", ".venv", "venv",
  "__pycache__", ".next", ".cache", "coverage", "vendor",
]);

export interface SecretFinding {
  kind: string;
  /** 命中值的 sha256。放行和记住都靠它，值本身不出现在任何地方。 */
  fingerprint: string;
}

export interface SecretScanResult {
  /** prompt 里命中的秘密（类型+指纹，没有值）。 */
  findings: SecretFinding[];
  /** 兼容旧调用方：只有类型。 */
  prompt_kinds: string[];
  /** 工作区暴露的凭据文件相对路径（只看名字，不读内容）。 */
  workspace_files: string[];
  /** 深扫是否撞到上限提前停了（明说没扫完，不假装全扫过）。 */
  workspace_scan_truncated: boolean;
}

export function scanPromptSecrets(prompt: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const seen = new Set<string>();
  for (const [kind, re] of PROMPT_PATTERNS) {
    re.lastIndex = 0;
    for (const match of prompt.matchAll(re)) {
      const fingerprint = createHash("sha256").update(match[0], "utf8").digest("hex");
      if (seen.has(fingerprint)) continue;
      seen.add(fingerprint);
      findings.push({ kind, fingerprint });
    }
  }
  return findings;
}

export function scanWorkspaceExposure(workspacePath: string | null): { files: string[]; truncated: boolean } {
  if (!workspacePath) return { files: [], truncated: false };
  const files: string[] = [];
  let visited = 0;
  let truncated = false;
  const walk = (dir: string, rel: string, depth: number): void => {
    if (depth > 4 || truncated) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > 4000 || files.length >= 40) { truncated = true; return; }
      const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(join(dir, entry.name), childRel, depth + 1);
        continue;
      }
      if (EXPOSED_NAMES.has(entry.name) || /^\.env\./.test(entry.name) || /\.(?:pem|key|p12|pfx)$/i.test(entry.name)) {
        files.push(childRel);
      }
    }
  };
  walk(workspacePath, "", 0);
  return { files, truncated };
}

export function preRunSecretScan(prompt: string, workspacePath: string | null): SecretScanResult {
  const findings = scanPromptSecrets(prompt);
  const workspace = scanWorkspaceExposure(workspacePath);
  return {
    findings,
    prompt_kinds: [...new Set(findings.map((f) => f.kind))],
    workspace_files: workspace.files,
    workspace_scan_truncated: workspace.truncated,
  };
}

export function secretScanWarning(result: SecretScanResult): string | null {
  const parts: string[] = [];
  if (result.prompt_kinds.length > 0) {
    parts.push(`这条消息里有疑似秘密（${result.prompt_kinds.join("、")}），它会发给上游模型`);
  }
  if (result.workspace_files.length > 0) {
    parts.push(
      `工作区里有凭据文件 agent 能读到：${result.workspace_files.join("、")}${result.workspace_scan_truncated ? "（目录太大没扫完，可能还有）" : ""}。NexusCore 没有操作系统沙箱，拦不住它读，但工具输出入库前会脱敏`,
    );
  }
  return parts.length > 0 ? `${parts.join("；")}。不是你本意的话先取消这一轮` : null;
}
