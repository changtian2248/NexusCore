import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
  ERROR_CODES,
  type CredentialBackendId,
  type CredentialImportBody,
  type CredentialStatus,
  type VaultState,
} from "@nexuscore/contracts";
import type { Store } from "../db.js";
import { HttpError } from "../errors.js";
import { localized } from "../locale.js";
import { ensureProviderSchema } from "../providers/schema.js";
import type { SecretBackend } from "./backend.js";
import { PassphraseVault } from "./passphrase-vault.js";
import { DpapiBackend, SecretServiceBackend, type CommandRunner } from "./system-backends.js";
import { loc } from "@nexuscore/contracts";

/**
 * 凭据服务（A4）：数据库只存引用，明文只在后端和「拉起子进程那一刻」出现。
 *
 * 对外（API）能拿到的只有 CredentialStatus：已设置、末四位、后端、版本。
 * `resolve()` 是唯一能拿明文的口子，只许服务端内部的运行准备代码调，
 * 它不在任何路由上。谁想加一个「显示 Key」按钮，先读 C5 再说。
 */

export interface CredentialServiceOptions {
  /** 测试和排障用：强制某个后端。生产默认按平台选，系统库不行才退口令库。 */
  backend?: CredentialBackendId;
  env?: NodeJS.ProcessEnv;
  runner?: CommandRunner;
  platform?: NodeJS.Platform;
  now?: () => string;
}

interface CredentialRow {
  ref: string;
  backend: string;
  last4: string | null;
  version: number;
  created_at: string;
  updated_at: string | null;
}

export class CredentialService {
  private readonly store: Store;
  private readonly backends: Record<CredentialBackendId, SecretBackend>;
  private readonly active: SecretBackend;
  private readonly now: () => string;
  private readonly env: NodeJS.ProcessEnv;

  constructor(store: Store, dataDir: string, options: CredentialServiceOptions = {}) {
    ensureProviderSchema(store);
    this.store = store;
    this.now = options.now ?? (() => new Date().toISOString());
    const env = options.env ?? process.env;
    this.env = env;
    const platform = options.platform ?? process.platform;
    this.backends = {
      linux_secret_service: new SecretServiceBackend({
        env,
        platform,
        ...(options.runner !== undefined ? { runner: options.runner } : {}),
      }),
      windows_dpapi: new DpapiBackend(dataDir, {
        platform,
        ...(options.runner !== undefined ? { runner: options.runner } : {}),
      }),
      passphrase_vault: new PassphraseVault(dataDir),
    };
    const forced =
      options.backend ??
      (env["NEXUSCORE_CREDENTIAL_BACKEND"] as CredentialBackendId | undefined);
    if (forced !== undefined && this.backends[forced] !== undefined) {
      this.active = this.backends[forced];
    } else if (platform === "win32") {
      this.active = this.backends.windows_dpapi;
    } else if (platform === "linux" && this.backends.linux_secret_service.info().available) {
      this.active = this.backends.linux_secret_service;
    } else {
      // macOS 的 Keychain 还没做（security CLI 把密码放 argv 的用法不能用），
      // 先走口令库并在 alternatives 里说清，不假装支持。
      this.active = this.backends.passphrase_vault;
    }
    // 部署方可以用环境变量自动解锁（无头服务）。这比交互输口令弱——口令
    // 进了进程环境，同机同用户读得到——所以只认显式设置，文档里写明代价。
    const autoPassphrase = env["NEXUSCORE_VAULT_PASSPHRASE"];
    if (
      autoPassphrase !== undefined &&
      autoPassphrase !== "" &&
      this.active.id === "passphrase_vault" &&
      this.active.passphraseState() === "locked"
    ) {
      this.active.unlock?.(autoPassphrase);
    }
  }

  get backendId(): CredentialBackendId {
    return this.active.id;
  }

  state(): VaultState {
    return {
      backend: this.active.info(),
      passphrase_state: this.active.passphraseState(),
      alternatives: Object.values(this.backends)
        .filter((backend) => backend.id !== this.active.id)
        .map((backend) => backend.info()),
    };
  }

  initialize(passphrase: string): VaultState {
    if (this.active.initialize === undefined) {
      throw new HttpError(ERROR_CODES.PROVIDER_INVALID, loc("当前后端是系统凭据库，没有口令要设", "The current backend is the system credential store, so there's no passphrase to set"), null);
    }
    this.active.initialize(passphrase);
    return this.state();
  }

  unlock(passphrase: string): VaultState {
    if (this.active.unlock === undefined) {
      throw new HttpError(ERROR_CODES.PROVIDER_INVALID, loc("当前后端是系统凭据库，不用解锁", "The current backend is the system credential store, so there's nothing to unlock"), null);
    }
    this.active.unlock(passphrase);
    return this.state();
  }

  lock(): VaultState {
    this.active.lock?.();
    return this.state();
  }

  /** 建一条新引用并立刻写入。明文不经过数据库。 */
  create(secret: string): CredentialStatus {
    const ref = `cred_${randomUUID()}`;
    const now = this.now();
    // 先写后端再落引用：后端失败（库锁着）时数据库里不留一条指向空气的引用。
    this.active.set(ref, secret);
    this.store.db
      .prepare(
        "INSERT INTO credential_refs (ref, backend, last4, version, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)",
      )
      .run(ref, this.active.id, last4Of(secret), now, now);
    return this.status(ref)!;
  }

  /** 替换（轮换）。引用不变，版本 +1，所以引用它的实例不用改任何东西。 */
  replace(ref: string, secret: string): CredentialStatus {
    const row = this.row(ref);
    if (row === undefined) {
      throw new HttpError(ERROR_CODES.CREDENTIAL_NOT_SET, loc("这条凭据引用不存在", "That credential reference doesn't exist"), null, { ref });
    }
    this.backendOf(row).set(ref, secret);
    this.store.db
      .prepare("UPDATE credential_refs SET last4 = ?, version = version + 1, updated_at = ? WHERE ref = ?")
      .run(last4Of(secret), this.now(), ref);
    return this.status(ref)!;
  }

  /** 清除：后端删明文，引用留着并标未设置，实例关系不散架。 */
  clear(ref: string): CredentialStatus {
    const row = this.row(ref);
    if (row === undefined) {
      throw new HttpError(ERROR_CODES.CREDENTIAL_NOT_SET, loc("这条凭据引用不存在", "That credential reference doesn't exist"), null, { ref });
    }
    this.backendOf(row).delete(ref);
    this.store.db
      .prepare("UPDATE credential_refs SET last4 = NULL, version = version + 1, updated_at = ? WHERE ref = ?")
      .run(this.now(), ref);
    return this.status(ref)!;
  }

  /** 引用和明文一起删（删供应商/实例时用）。库锁着也得能删引用，明文留待解锁后清。 */
  destroy(ref: string): void {
    const row = this.row(ref);
    if (row === undefined) return;
    try {
      this.backendOf(row).delete(ref);
    } catch {
      // 库锁着删不掉明文。引用先删，库里会留一条没人引用的密文——解不开也用不上，
      // 清理孤儿密文的维护动作还没做，不假装它存在。
    }
    this.store.db.prepare("DELETE FROM credential_refs WHERE ref = ?").run(ref);
  }

  /**
   * C19 恢复：把备份里的钥匙按原引用写回本机凭据库。
   * 引用必须原样保留（供应商/实例行里指的就是它），后端用本机当前后端——
   * 源机器是 DPAPI、新机器是口令库时，引用行里的后端名不能跟着包走。
   */
  restore(ref: string, secret: string): CredentialStatus {
    if (!/^cred_[A-Za-z0-9-]{8,80}$/.test(ref)) {
      throw new HttpError(ERROR_CODES.CREDENTIAL_CORRUPT, localized(loc("备份里的凭据引用形状不对", "A credential reference in the backup has the wrong shape")), null);
    }
    this.active.set(ref, secret);
    const now = this.now();
    this.store.db.prepare(
      `INSERT INTO credential_refs (ref, backend, last4, version, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?)
       ON CONFLICT(ref) DO UPDATE SET backend = excluded.backend, last4 = excluded.last4,
         version = credential_refs.version + 1, updated_at = excluded.updated_at`,
    ).run(ref, this.active.id, last4Of(secret), now, now);
    return this.status(ref)!;
  }

  /** 备份采集用：全部引用（只有引用名，明文还是走 resolve）。 */
  listRefs(): string[] {
    return (this.store.db.prepare("SELECT ref FROM credential_refs WHERE last4 IS NOT NULL ORDER BY ref").all() as unknown as { ref: string }[])
      .map((row) => row.ref);
  }

  status(ref: string | null): CredentialStatus | null {
    if (ref === null) return null;
    const row = this.row(ref);
    if (row === undefined) return null;
    return {
      ref: row.ref,
      set: row.last4 !== null,
      last4: row.last4,
      backend: row.backend as CredentialBackendId,
      version: row.version,
      updated_at: row.updated_at,
    };
  }

  /**
   * 唯一拿明文的口子。只许运行准备代码调，用完别存、别记、别进事件。
   * 库锁着时抛 423，调用方要把「去解锁」原样告诉用户，不许当成没配 Key。
   */
  resolve(ref: string | null): string | null {
    if (ref === null) return null;
    const row = this.row(ref);
    if (row === undefined || row.last4 === null) return null;
    return this.backendOf(row).get(ref);
  }

  /**
   * 从外部文件/环境读一把钥匙进来。只回明文给调用方立刻入库，
   * 错误信息里只有路径和变量名，永远没有值（连长度都没有）。
   */
  readExternalSecret(source: CredentialImportBody["source"]): { secret: string; warnings: string[] } {
    const warnings: string[] = [];
    if (source.kind === "environment") {
      const value = this.env[source.variable];
      const secret = value === undefined ? "" : value.trim();
      if (secret === "") {
        throw new HttpError(ERROR_CODES.CREDENTIAL_NOT_SET, loc(`服务端环境里没有 ${source.variable}`, `The service environment has no ${source.variable}`), loc("检查变量名，或者改用文件导入", "Check the variable name, or import from a file instead"));
      }
      warnings.push("钥匙来自服务端进程环境。导入之后它进了凭据库，环境里那份可以撤掉，少一处暴露。");
      return { secret, warnings };
    }
    if (!isAbsolute(source.path)) {
      throw new HttpError(ERROR_CODES.PROVIDER_INVALID, loc("凭据文件要给绝对路径", "The credential file needs an absolute path"), null);
    }
    if (!existsSync(source.path)) {
      throw new HttpError(ERROR_CODES.CREDENTIAL_NOT_SET, loc(`凭据文件不存在：${source.path}`, `The credential file doesn't exist: ${source.path}`), null);
    }
    const stat = statSync(source.path);
    if (!stat.isFile() || stat.size > 64 * 1024) {
      throw new HttpError(ERROR_CODES.PROVIDER_INVALID, loc("凭据文件不像一份密钥文件", "The credential file doesn't look like a key file"), loc("它应该是几十字节到几 KB 的普通文件", "It should be a plain file of a few dozen bytes to a few KB"));
    }
    if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
      warnings.push(`这个文件同机别人也能读（权限 ${(stat.mode & 0o777).toString(8)}）。建议 chmod 600，或者导入后删掉它。`);
    }
    const text = readFileSync(source.path, "utf8");
    if (source.kind === "raw_file") {
      const secret = text.trim();
      if (secret === "" || /\s/.test(secret)) {
        throw new HttpError(ERROR_CODES.PROVIDER_INVALID, loc("文件内容不像一把钥匙", "The file's contents don't look like a key"), loc("原始文件应该只有钥匙本身；KEY=value 形态请用 env_file 并指明变量名", "A raw file should hold only the key itself; for KEY=value shape, use env_file and name the variable"));
      }
      return { secret, warnings };
    }
    for (const line of text.split(/\r?\n/)) {
      const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
      if (match === null || match[1] !== source.variable) continue;
      let value = match[2]!.trim();
      const quoted = /^("((?:[^"\\]|\\.)*)"|'([^']*)')(?:\s+#.*)?$/.exec(value);
      if (quoted !== null) {
        value = quoted[2] ?? quoted[3] ?? "";
      } else {
        value = value.split(/\s+#/)[0]!.trim();
      }
      if (value === "") break;
      return { secret: value, warnings };
    }
    throw new HttpError(
      ERROR_CODES.CREDENTIAL_NOT_SET,
      loc(`文件里没有 ${source.variable} 这一项（或它为空）`, `The file has no ${source.variable} entry (or it's empty)`),
      loc("检查变量名。NexusCore 不会把文件内容摆出来帮你对。", "Check the variable name. NexusCore won't lay out the file's contents to help you compare."),
    );
  }

  private row(ref: string): CredentialRow | undefined {
    return this.store.db.prepare("SELECT * FROM credential_refs WHERE ref = ?").get(ref) as
      | CredentialRow
      | undefined;
  }

  private backendOf(row: CredentialRow): SecretBackend {
    const backend = this.backends[row.backend as CredentialBackendId];
    if (backend === undefined) {
      throw new HttpError(ERROR_CODES.CREDENTIAL_CORRUPT, loc(`凭据后端不认识：${row.backend}`, `Unrecognized credential backend: ${row.backend}`), null);
    }
    return backend;
  }
}

function last4Of(secret: string): string {
  // 短于 8 位的「Key」多半是本地服务的占位符，末四位就等于大半把钥匙，不显示。
  return secret.length >= 8 ? secret.slice(-4) : "••••";
}
