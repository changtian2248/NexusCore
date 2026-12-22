import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ERROR_CODES, type CredentialBackendInfo } from "@nexuscore/contracts";
import { HttpError } from "../errors.js";
import { writeFileAtomicRestricted, type SecretBackend } from "./backend.js";
import { loc } from "@nexuscore/contracts";
import { localized } from "../locale.js";

/**
 * 口令加密的本地凭据库——系统凭据库不可用时的退路（A4）。
 *
 * 强度得明说，不能装成系统凭据库：文件本身是 AES-256-GCM，密钥由口令经
 * scrypt（N=32768, r=8, p=1）派生，拿到文件的人只能离线猜口令，猜的成本
 * 由口令强度决定。它比系统凭据库弱在两处：一是没人替你管解锁状态，服务端
 * 重启就得重新输口令；二是口令忘了数据就真没了，没有找回。这两句原样进
 * API 的 strength 字段，设置页直接显示。
 *
 * 每条凭据单独一个 IV、AAD 绑引用名，所以把两条密文对调也解不开。
 * 口令和派生密钥只在内存里，锁定即清零。
 */

const VAULT_VERSION = 1;
const CHECK_PLAINTEXT = "nexuscore-vault-v1";
const SCRYPT = { N: 32768, r: 8, p: 1, keylen: 32, maxmem: 128 * 1024 * 1024 } as const;
export const MIN_PASSPHRASE_LENGTH = 8;

interface Sealed {
  iv: string;
  tag: string;
  data: string;
}

interface VaultFile {
  version: number;
  kdf: { algo: "scrypt"; salt: string; N: number; r: number; p: number; keylen: number };
  check: Sealed;
  entries: Record<string, Sealed & { updated_at: string }>;
  created_at: string;
}

function seal(key: Buffer, aad: string, plaintext: string): Sealed {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return {
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: data.toString("base64"),
  };
}

function unseal(key: Buffer, aad: string, sealed: Sealed): string {
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64"));
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(sealed.data, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

export class PassphraseVault implements SecretBackend {
  readonly id = "passphrase_vault" as const;
  private readonly path: string;
  private key: Buffer | null = null;

  constructor(dataDir: string) {
    this.path = join(dataDir, "credentials", "vault.json");
  }

  info(): CredentialBackendInfo {
    return {
      id: this.id,
      label: localized(loc("口令加密的本地凭据库", "Passphrase-encrypted local credential vault")),
      available: true,
      verified_here: true,
      strength: localized(loc(
        "退路，不是系统凭据库。文件用 AES-256-GCM 加密，密钥由你的口令经 scrypt 派生；" +
        "拿到文件的人只能离线猜口令，安全性基本等于口令强度。服务端重启后要重新输口令解锁，" +
        "口令忘了里面的 Key 就找不回来，只能去各家平台重新签发。",
        "A fallback, not a system credential store. The file is encrypted with AES-256-GCM and the key comes from your passphrase through scrypt, so whoever gets the file can only guess the passphrase offline — the security is basically the passphrase's strength. After a server restart you'll enter the passphrase again to unlock it, and a forgotten passphrase means the keys inside aren't coming back; reissue them on each platform.",
      )),
      unavailable_reason: null,
    };
  }

  passphraseState(): "uninitialized" | "locked" | "unlocked" {
    if (!existsSync(this.path)) return "uninitialized";
    return this.key === null ? "locked" : "unlocked";
  }

  initialize(passphrase: string): void {
    if (existsSync(this.path)) {
      throw new HttpError(
        ERROR_CODES.CREDENTIAL_VAULT_UNINITIALIZED,
        loc("凭据库已经初始化过了", "The credential vault is already initialized"),
        loc("直接用原来的口令解锁；忘了口令只能删库重建，里面的 Key 要去各家平台重新签发", "Unlock it with the original passphrase. A forgotten passphrase means deleting the vault and rebuilding it, with the keys inside reissued at each provider"),
      );
    }
    if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
      throw new HttpError(
        ERROR_CODES.PROVIDER_INVALID,
        loc(`口令至少 ${MIN_PASSPHRASE_LENGTH} 位`, `The passphrase needs at least ${MIN_PASSPHRASE_LENGTH} characters`),
        loc("这把口令是整库唯一的防线，长一点比复杂更管用", "This passphrase is the whole vault's only line of defense; length helps more than complexity"),
      );
    }
    const salt = randomBytes(32);
    const key = scryptSync(passphrase, salt, SCRYPT.keylen, SCRYPT);
    const file: VaultFile = {
      version: VAULT_VERSION,
      kdf: {
        algo: "scrypt",
        salt: salt.toString("base64"),
        N: SCRYPT.N,
        r: SCRYPT.r,
        p: SCRYPT.p,
        keylen: SCRYPT.keylen,
      },
      check: seal(key, "vault-check", CHECK_PLAINTEXT),
      entries: {},
      created_at: new Date().toISOString(),
    };
    writeFileAtomicRestricted(this.path, `${JSON.stringify(file, null, 2)}\n`);
    this.key = key;
  }

  unlock(passphrase: string): void {
    const file = this.read();
    let key: Buffer;
    try {
      key = scryptSync(passphrase, Buffer.from(file.kdf.salt, "base64"), file.kdf.keylen, {
        N: file.kdf.N,
        r: file.kdf.r,
        p: file.kdf.p,
        maxmem: SCRYPT.maxmem,
      });
    } catch {
      throw new HttpError(
        ERROR_CODES.CREDENTIAL_CORRUPT,
        loc("凭据库 KDF 参数损坏", "The credential vault KDF parameters are corrupt"),
        loc("文件可能损坏了或被改过", "The file may be damaged or modified"),
      );
    }
    let check: string;
    try {
      check = unseal(key, "vault-check", file.check);
    } catch {
      key.fill(0);
      throw new HttpError(
        ERROR_CODES.CREDENTIAL_BAD_PASSPHRASE,
        loc("口令不对", "That passphrase isn't right"),
        loc("再试一次；忘了口令没有找回，只能删库重建并重新签发各家的 Key", "Try again. A forgotten passphrase can't be recovered — the vault has to be deleted and rebuilt, and each provider's key reissued"),
      );
    }
    const expected = Buffer.from(CHECK_PLAINTEXT);
    const got = Buffer.from(check);
    if (got.length !== expected.length || !timingSafeEqual(got, expected)) {
      key.fill(0);
      throw new HttpError(ERROR_CODES.CREDENTIAL_CORRUPT, loc("凭据库校验值对不上", "The credential vault's check value doesn't match"), loc("文件可能被改过", "The file may have been modified"));
    }
    this.key?.fill(0);
    this.key = key;
  }

  lock(): void {
    this.key?.fill(0);
    this.key = null;
  }

  set(ref: string, secret: string): void {
    const key = this.requireKey();
    const file = this.read();
    file.entries[ref] = { ...seal(key, ref, secret), updated_at: new Date().toISOString() };
    writeFileAtomicRestricted(this.path, `${JSON.stringify(file, null, 2)}\n`);
  }

  get(ref: string): string | null {
    const key = this.requireKey();
    const entry = this.read().entries[ref];
    if (entry === undefined) return null;
    try {
      return unseal(key, ref, entry);
    } catch {
      throw new HttpError(
        ERROR_CODES.CREDENTIAL_CORRUPT,
        loc("这条凭据解不开", "This credential won't decrypt"),
        loc("文件可能被改过或损坏了。去对应平台重新签发一把 Key，再在这里替换", "The file may have been modified or damaged. Reissue a key at the provider, then replace it here"),
        { ref },
      );
    }
  }

  delete(ref: string): void {
    this.requireKey();
    const file = this.read();
    if (file.entries[ref] === undefined) return;
    delete file.entries[ref];
    writeFileAtomicRestricted(this.path, `${JSON.stringify(file, null, 2)}\n`);
  }

  private requireKey(): Buffer {
    if (!existsSync(this.path)) {
      throw new HttpError(
        ERROR_CODES.CREDENTIAL_VAULT_UNINITIALIZED,
        loc("凭据库还没初始化", "The credential vault isn't initialized yet"),
        loc("先在设置里给本地凭据库设一把口令", "Set a passphrase for the local credential vault in Settings first"),
      );
    }
    if (this.key === null) {
      throw new HttpError(
        ERROR_CODES.CREDENTIAL_VAULT_LOCKED,
        loc("凭据库锁着", "The credential vault is locked"),
        loc("输口令解锁后才能存取 Key；这台机器没有可用的系统凭据库，所以每次服务端重启都要解一次", "Enter the passphrase to unlock it before keys can be stored or read. This machine has no usable system credential store, so every service restart needs one unlock"),
      );
    }
    return this.key;
  }

  private read(): VaultFile {
    if (!existsSync(this.path)) {
      throw new HttpError(
        ERROR_CODES.CREDENTIAL_VAULT_UNINITIALIZED,
        loc("凭据库还没初始化", "The credential vault isn't initialized yet"),
        loc("先在设置里给本地凭据库设一把口令", "Set a passphrase for the local credential vault in Settings first"),
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.path, "utf8"));
    } catch {
      throw new HttpError(ERROR_CODES.CREDENTIAL_CORRUPT, loc("凭据库文件不是合法 JSON", "The credential vault file isn't valid JSON"), loc("文件可能损坏了", "The file may be damaged"));
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new HttpError(ERROR_CODES.CREDENTIAL_CORRUPT, loc("凭据库文件结构无效", "The credential vault file structure is invalid"), loc("文件可能损坏了", "The file may be damaged"));
    }
    const file = parsed as Partial<VaultFile>;
    const kdf = file.kdf as Partial<VaultFile["kdf"]> | undefined;
    const check = file.check as Partial<Sealed> | undefined;
    if (
      file.version !== VAULT_VERSION ||
      kdf === null || typeof kdf !== "object" ||
      kdf.algo !== "scrypt" ||
      typeof kdf.salt !== "string" || kdf.salt === "" ||
      kdf.keylen !== 32 ||
      typeof kdf.N !== "number" || !Number.isInteger(kdf.N) || kdf.N < 2 ||
      typeof kdf.r !== "number" || !Number.isInteger(kdf.r) || kdf.r < 1 ||
      typeof kdf.p !== "number" || !Number.isInteger(kdf.p) || kdf.p < 1 ||
      check === null || typeof check !== "object" ||
      typeof check.iv !== "string" || typeof check.tag !== "string" || typeof check.data !== "string" ||
      file.entries === null || typeof file.entries !== "object" || Array.isArray(file.entries)
    ) {
      throw new HttpError(
        ERROR_CODES.CREDENTIAL_CORRUPT,
        loc(`凭据库版本或结构不认识（${String(file.version)}）`, `Unrecognized credential vault version or structure (${String(file.version)})`),
        loc("别用旧版本硬开新库，或检查文件是否损坏", "Don't force a new vault open with an old version, and check whether the file is damaged"),
      );
    }
    return file as VaultFile;
  }
}
