import { randomUUID } from "node:crypto";
import {
  ERROR_CODES,
  type CredentialBackendId,
  type CredentialStatus,
  type VaultState,
} from "@nexuscore/contracts";
import type { Store } from "../db.js";
import { HttpError } from "../errors.js";
import { ensureProviderSchema } from "../providers/schema.js";
import type { SecretBackend } from "./backend.js";
import { PassphraseVault } from "./passphrase-vault.js";
import { DpapiBackend, SecretServiceBackend, type CommandRunner } from "./system-backends.js";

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

  constructor(store: Store, dataDir: string, options: CredentialServiceOptions = {}) {
    ensureProviderSchema(store);
    this.store = store;
    this.now = options.now ?? (() => new Date().toISOString());
    const env = options.env ?? process.env;
    const platform = options.platform ?? process.platform;
    this.backends = {
      linux_secret_service: new SecretServiceBackend({
        env,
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
      throw new HttpError(ERROR_CODES.PROVIDER_INVALID, "当前后端是系统凭据库，没有口令要设", null);
    }
    this.active.initialize(passphrase);
    return this.state();
  }

  unlock(passphrase: string): VaultState {
    if (this.active.unlock === undefined) {
      throw new HttpError(ERROR_CODES.PROVIDER_INVALID, "当前后端是系统凭据库，不用解锁", null);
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
      throw new HttpError(ERROR_CODES.CREDENTIAL_NOT_SET, "这条凭据引用不存在", null, { ref });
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
      throw new HttpError(ERROR_CODES.CREDENTIAL_NOT_SET, "这条凭据引用不存在", null, { ref });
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

  private row(ref: string): CredentialRow | undefined {
    return this.store.db.prepare("SELECT * FROM credential_refs WHERE ref = ?").get(ref) as
      | CredentialRow
      | undefined;
  }

  private backendOf(row: CredentialRow): SecretBackend {
    const backend = this.backends[row.backend as CredentialBackendId];
    if (backend === undefined) {
      throw new HttpError(ERROR_CODES.CREDENTIAL_CORRUPT, `凭据后端不认识：${row.backend}`, null);
    }
    return backend;
  }
}

function last4Of(secret: string): string {
  // 短于 8 位的「Key」多半是本地服务的占位符，末四位就等于大半把钥匙，不显示。
  return secret.length >= 8 ? secret.slice(-4) : "••••";
}
