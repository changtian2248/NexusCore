import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import type { CredentialBackendId, CredentialBackendInfo } from "@nexuscore/contracts";

/**
 * 凭据后端的共同形状（A4）。
 *
 * 三条路：Linux Secret Service、Windows DPAPI、口令加密本地库（退路）。
 * 后端只管「引用 → 明文」这一个映射，元数据（末四位、版本、谁引用它）
 * 在 CredentialService 和数据库里。这样换后端不用动业务代码，测试也能
 * 把每条路单独真跑。
 *
 * 明文进出后端只有 set/get 两个口子。后端不许记日志，错误信息里不许带
 * 秘密的任何一部分——连长度都别带。
 */
export interface SecretBackend {
  readonly id: CredentialBackendId;
  info(): CredentialBackendInfo;
  /** not_needed = 系统凭据库在管，没有口令这回事。 */
  passphraseState(): "not_needed" | "uninitialized" | "locked" | "unlocked";
  initialize?(passphrase: string): void;
  unlock?(passphrase: string): void;
  lock?(): void;
  set(ref: string, secret: string): void;
  get(ref: string): string | null;
  delete(ref: string): void;
}

/**
 * 受限权限的原子写：同目录临时文件（0600）→ rename。
 * Windows 上 mode 基本不起作用，ACL 收紧是打包阶段的事（D19），
 * 这里不假装 chmod 在 Windows 上管用。
 */
export function writeFileAtomicRestricted(path: string, content: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Windows 上 chmod 可能失败，不拖垮写入本身。
  }
  const tmp = join(dir, `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  try {
    writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // Windows 上 chmod 可能失败，不拖垮写入本身。
    }
    renameSync(tmp, path);
    try {
      chmodSync(path, 0o600);
    } catch {
      // 同上。
    }
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // 清理失败不盖住原始错误。
    }
    throw error;
  }
}
