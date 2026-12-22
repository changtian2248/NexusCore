import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * 受管配置流水线的通用部分（A4）：遮盖、diff、原子写、失败回滚。
 *
 * 流水线全貌是 生成 → 校验 → 预览 diff → 漂移检测 → 原子写入 →
 * 基线哈希 → 失败回滚。生成和校验逐家不同（native-config.ts），
 * 这一份管不分家的那几步，这样「一次变更要么全成要么回滚」只有一处实现。
 */

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * 配置文本遮盖。diff、历史、错误信息全走这里。
 *
 * 规则认键名加值形态，不只认 sk-：apiKey / ANTHROPIC_API_KEY / token /
 * password 这类键的值整段遮掉，Bearer 和长十六进制也遮。宁可多遮一行
 * 无害的，也不能让 Key 进历史表。
 */
export function redactConfigText(text: string): { text: string; redacted: boolean } {
  let redacted = false;
  const mark = (replacement: string) => {
    redacted = true;
    return replacement;
  };
  let out = text;
  // YAML: apiKey: value / "apiKey": "value"（JSON）
  out = out.replace(
    /("?(?:apiKey|api_key|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|OPENAI_API_KEY|CODEX_API_KEY|DEEPSEEK_API_KEY|access_token|refresh_token|password|secret|token)"?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,}\]]+)/gi,
    (whole, prefix: string, value: string) =>
      value === '""' || value === "''" || value === "null" ? whole : mark(`${prefix}"***"`),
  );
  out = out.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, (_whole, scheme: string) => mark(`${scheme}***@`));
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, () => mark("sk-***"));
  out = out.replace(/\bBearer\s+[A-Za-z0-9._+/=-]{8,}/gi, () => mark("Bearer ***"));
  out = out.replace(/\b[A-Fa-f0-9]{40,}\b/g, () => mark("***"));
  return { text: out, redacted };
}

/**
 * 统一 diff（LCS）。配置文件就几百行，不用上 Myers。
 * 两边都先遮盖——diff 是要摆给人看的，Key 不该因为「预览」就露出来。
 */
export function unifiedDiff(before: string | null, after: string, label: string): string {
  const rawA = before === null ? [] : before.split(/\r?\n/);
  const rawB = after.split(/\r?\n/);
  while (rawA.length > 0 && rawA[rawA.length - 1] === "") rawA.pop();
  while (rawB.length > 0 && rawB[rawB.length - 1] === "") rawB.pop();
  if (rawA.join("\n") === rawB.join("\n")) return "";

  const a = before === null ? [] : redactConfigText(before).text.split(/\r?\n/);
  const b = redactConfigText(after).text.split(/\r?\n/);
  while (a.length > 0 && a[a.length - 1] === "") a.pop();
  while (b.length > 0 && b[b.length - 1] === "") b.pop();
  if (a.join("\n") === b.join("\n")) {
    return [`--- ${label}（现在）`, `+++ ${label}（应用后）`, "（仅敏感值变更，已遮盖）"].join("\n");
  }

  const table: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i]![j] =
        a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const ops: { kind: " " | "-" | "+"; line: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      ops.push({ kind: " ", line: a[i]! });
      i += 1;
      j += 1;
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
      ops.push({ kind: "-", line: a[i]! });
      i += 1;
    } else {
      ops.push({ kind: "+", line: b[j]! });
      j += 1;
    }
  }
  while (i < a.length) ops.push({ kind: "-", line: a[i++]! });
  while (j < b.length) ops.push({ kind: "+", line: b[j++]! });

  // 只留变更前后各 3 行上下文，中间折叠。
  const keep = new Set<number>();
  ops.forEach((op, index) => {
    if (op.kind === " ") return;
    for (let k = Math.max(0, index - 3); k <= Math.min(ops.length - 1, index + 3); k += 1) keep.add(k);
  });
  const out = [`--- ${label}（现在）`, `+++ ${label}（应用后）`];
  let skipping = false;
  ops.forEach((op, index) => {
    if (!keep.has(index)) {
      if (!skipping) out.push("  …");
      skipping = true;
      return;
    }
    skipping = false;
    out.push(`${op.kind}${op.line}`);
  });
  return out.join("\n");
}

export interface FileWrite {
  path: string;
  content: string;
  /** 含凭据或可能含凭据的文件 0600，其余也 0600——受管 home 没理由给同机别人看。 */
  restricted: boolean;
}

export type FaultInjector = (phase: string) => void;

/**
 * 一组文件的原子写入：先拍快照，临时文件写好再逐个 rename，
 * 任何一步失败就把快照原样放回去（原来没有的文件删掉）。
 *
 * 单文件 rename 在同文件系统上是原子的；多文件没有真原子性可言，
 * 所以这里保证的是「失败后回到写之前」，不是「中间状态没人看得见」。
 * 这句话写在报告里，不吹。
 */
export function writeFilesWithRollback(writes: FileWrite[], fault?: FaultInjector): void {
  const snapshots = writes.map((write) => ({
    path: write.path,
    content: existsSync(write.path) ? readFileSync(write.path, "utf8") : null,
  }));
  const temps: string[] = [];
  try {
    for (const write of writes) {
      mkdirSync(dirname(write.path), { recursive: true, mode: 0o700 });
      const tmp = join(dirname(write.path), `.nxc-${process.pid}-${randomBytes(6).toString("hex")}`);
      temps.push(tmp);
      writeFileSync(tmp, write.content, { encoding: "utf8", mode: 0o600 });
      try {
        chmodSync(tmp, 0o600);
      } catch {
        // Windows
      }
      fault?.(`write-temp:${write.path}`);
    }
    writes.forEach((write, index) => {
      fault?.(`rename:${write.path}`);
      renameSync(temps[index]!, write.path);
    });
    fault?.("after-rename");
  } catch (error) {
    for (const tmp of temps) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // 临时文件清理失败不该盖住原始错误
      }
    }
    for (const snapshot of snapshots) {
      try {
        if (snapshot.content === null) rmSync(snapshot.path, { force: true });
        else {
          mkdirSync(dirname(snapshot.path), { recursive: true, mode: 0o700 });
          writeFileSync(snapshot.path, snapshot.content, { encoding: "utf8", mode: 0o600 });
        }
      } catch {
        // 回滚尽力而为；原始错误照样抛，调用方会把状态标成需要人工看。
      }
    }
    throw error;
  }
}
