import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { ERROR_CODES, loc } from "@nexuscore/contracts";
import { localized } from "../locale.js";
import { HttpError } from "../errors.js";
import type { CredentialService } from "../credentials/service.js";
import { SIGNATURE_DOMAIN, type ArchiveSigner, type SignatureInfo } from "./archive.js";

/**
 * C17 签名与信任根。
 *
 * 算法青柠没指定，选 Ed25519：Node 内置、密钥小、没有参数可调错。
 * 私钥进 C5 凭据库（和 API Key 同一个库、同一套解锁规矩），永远不进
 * 备份本身——备份里有私钥，签名就白签了。信任记录放数据目录下的
 * backup-trust.json，不放数据库：数据库会被备份恢复覆盖，能恢复出
 * 「可信公钥」的包就等于能自己给自己发信任。
 *
 * 信任判定只有三档：
 * - own/trusted：指纹在本地记录里，用本地存的公钥验（不是包自带的）。
 * - unknown：签名本身成立但这台机器没见过这个签名者。默认拒绝，
 *   用户核对指纹后显式确认才记住（首次信任）。换机恢复走这条。
 * - invalid：没签名、签名对不上、指纹和公钥对不上。恢复一律拒绝；
 *   用户显式「我知道风险」也只能进隔离预览看结构，应用不了。
 *   旧 .nxcbackup 没签名，算 invalid 的一种（legacy），恢复走单独的
 *   显式确认 + 可执行指向全剥掉的路，见 service.ts。
 */

export interface TrustRecord {
  own: { fingerprint: string; public_key_pem: string; credential_ref: string } | null;
  trusted: { fingerprint: string; public_key_pem: string; label: string; trusted_at: string }[];
}

export type SignatureVerdict =
  | { status: "own" | "trusted"; fingerprint: string }
  | { status: "unknown"; fingerprint: string; public_key_pem: string }
  | { status: "invalid"; fingerprint: string | null; reason: string };

export function fingerprintOf(publicKeyPem: string): string {
  const der = createPublicKey(publicKeyPem).export({ type: "spki", format: "der" });
  const hex = createHash("sha256").update(der).digest("hex");
  return (hex.match(/.{4}/g) ?? []).slice(0, 8).join("-");
}

export class BackupSigning {
  private readonly file: string;

  constructor(
    private readonly dataDir: string,
    private readonly credentials: CredentialService,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {
    this.file = join(dataDir, "backup-trust.json");
  }

  private load(): TrustRecord {
    if (!existsSync(this.file)) return { own: null, trusted: [] };
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.file, "utf8"));
    } catch (error) {
      throw new HttpError(
        ERROR_CODES.CREDENTIAL_CORRUPT,
        localized(loc("备份信任记录文件损坏，拒绝继续", "The backup trust file is corrupt; refusing to continue")),
        localized(loc(`请检查或恢复 ${this.file}。NexusCore 不会悄悄重置本机签名身份。原错误：${error instanceof Error ? error.message : "未知"}`, `Inspect or restore ${this.file}. NexusCore won't silently reset this machine's signing identity. Original error: ${error instanceof Error ? error.message : "unknown"}`)),
      );
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new HttpError(
        ERROR_CODES.CREDENTIAL_CORRUPT,
        localized(loc("备份信任记录格式无效，拒绝继续", "The backup trust file has an invalid shape; refusing to continue")),
        localized(loc(`请检查或恢复 ${this.file}。`, `Inspect or restore ${this.file}.`)),
      );
    }
    const raw = parsed as Partial<TrustRecord>;
    if (raw.own !== null && raw.own !== undefined) {
      if (
        typeof raw.own !== "object" ||
        typeof raw.own.fingerprint !== "string" ||
        typeof raw.own.public_key_pem !== "string" ||
        typeof raw.own.credential_ref !== "string"
      ) {
        throw new HttpError(
          ERROR_CODES.CREDENTIAL_CORRUPT,
          localized(loc("备份信任记录中的本机身份字段损坏", "The local signing identity entry in the backup trust file is corrupt")),
          localized(loc(`请检查或恢复 ${this.file}。`, `Inspect or restore ${this.file}.`)),
        );
      }
    }
    return { own: raw.own ?? null, trusted: Array.isArray(raw.trusted) ? raw.trusted : [] };
  }

  private save(record: TrustRecord): void {
    mkdirSync(this.dataDir, { recursive: true });
    const tmp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
      try { chmodSync(tmp, 0o600); } catch { /* Windows ACL 是打包阶段的事 */ }
      renameSync(tmp, this.file);
      try { chmodSync(this.file, 0o600); } catch { /* Windows ACL 是打包阶段的事 */ }
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
  }

  /** 本机签名身份。没有就现生成，私钥立刻进凭据库；库锁着就明说，不产无签名包。 */
  signer(): ArchiveSigner {
    const record = this.load();
    let own = record.own;
    let privatePem: string | null = own === null ? null : this.credentials.resolve(own.credential_ref);
    if (own === null || privatePem === null) {
      if (own !== null && privatePem === null) {
        // 有身份记录但拿不到私钥：多半是凭据库锁着或换了后端。悄悄换一把
        // 新钥匙会让旧包全变 unknown，必须让用户先解锁。
        throw new HttpError(
          ERROR_CODES.BACKUP_NOT_ALLOWED,
          localized(loc("拿不到本机备份签名私钥", "Can't get this machine's backup signing private key")),
          localized(loc("凭据库可能锁着。先解锁再备份——NexusCore 不会为了赶进度产出无签名的包，也不会悄悄换一把新钥匙让旧包全变陌生包。", "The credential store may be locked. Unlock it, then back up — NexusCore won't produce an unsigned package to save time, and it won't quietly swap in a new key and turn every old package into a stranger.")),
        );
      }
      const pair = generateKeyPairSync("ed25519");
      const publicKeyPem = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
      privatePem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
      let status;
      try {
        status = this.credentials.create(privatePem);
      } catch (error) {
        throw new HttpError(
          ERROR_CODES.BACKUP_NOT_ALLOWED,
          localized(loc("签名私钥进不了凭据库，备份没有继续", "The signing private key couldn't go into the credential store, so the backup didn't continue")),
          localized(loc(`先初始化或解锁凭据库。原错误：${error instanceof Error ? error.message : "未知"}`, `Initialize or unlock the credential store first. Original error: ${error instanceof Error ? error.message : "unknown"}`)),
        );
      }
      own = { fingerprint: fingerprintOf(publicKeyPem), public_key_pem: publicKeyPem, credential_ref: status.ref };
      record.own = own;
      this.save(record);
    }
    const key = createPrivateKey(privatePem);
    return {
      fingerprint: own.fingerprint,
      publicKeyPem: own.public_key_pem,
      sign: (data) => cryptoSign(null, data, key),
    };
  }

  ownFingerprint(): string | null {
    return this.load().own?.fingerprint ?? null;
  }

  /** 签名私钥的凭据引用，采集凭据时必须排除它。 */
  ownCredentialRef(): string | null {
    return this.load().own?.credential_ref ?? null;
  }

  verdict(signature: SignatureInfo | null): SignatureVerdict {
    if (signature === null) return { status: "invalid", fingerprint: null, reason: localized(loc("这个包没有签名", "This package has no signature")) };
    let actualFingerprint: string;
    try {
      actualFingerprint = fingerprintOf(signature.public_key_pem);
    } catch {
      return { status: "invalid", fingerprint: null, reason: localized(loc("签名公钥解析不了", "The signing public key won't parse")) };
    }
    if (actualFingerprint !== signature.fingerprint) {
      return { status: "invalid", fingerprint: actualFingerprint, reason: localized(loc("包里写的指纹和公钥对不上", "The fingerprint written in the package doesn't match the public key")) };
    }
    const record = this.load();
    const signed = Buffer.concat([Buffer.from(SIGNATURE_DOMAIN, "utf8"), signature.manifest_bytes]);
    const check = (pem: string): boolean => {
      try { return cryptoVerify(null, signed, createPublicKey(pem), Buffer.from(signature.signature_b64, "base64")); }
      catch { return false; }
    };
    if (record.own !== null && record.own.fingerprint === actualFingerprint) {
      return check(record.own.public_key_pem)
        ? { status: "own", fingerprint: actualFingerprint }
        : { status: "invalid", fingerprint: actualFingerprint, reason: localized(loc("指纹是本机的，签名却对不上——包被改过", "The fingerprint is this machine's but the signature doesn't match — the package was changed")) };
    }
    const trusted = record.trusted.find((item) => item.fingerprint === actualFingerprint);
    if (trusted !== undefined) {
      return check(trusted.public_key_pem)
        ? { status: "trusted", fingerprint: actualFingerprint }
        : { status: "invalid", fingerprint: actualFingerprint, reason: localized(loc("签名者可信，但签名对不上——包被改过", "The signer is trusted but the signature doesn't match — the package was changed")) };
    }
    // 陌生签名者：先确认签名本身成立（用包自带公钥只证明自洽，不证明可信），
    // 可信不可信等用户核对指纹。
    return check(signature.public_key_pem)
      ? { status: "unknown", fingerprint: actualFingerprint, public_key_pem: signature.public_key_pem }
      : { status: "invalid", fingerprint: actualFingerprint, reason: localized(loc("签名和清单对不上——内容被改过（改哈希也没用，哈希被签住了）", "The signature doesn't match the manifest — the content was changed (editing hashes doesn't help; the hashes are signed)")) };
  }

  /** 用户核对指纹后显式信任。指纹必须和包的一致，防界面传错。 */
  trust(signature: SignatureInfo, confirmedFingerprint: string, label = localized(loc("换机恢复时确认", "Confirmed during a machine-to-machine restore"))): void {
    const verdict = this.verdict(signature);
    if (verdict.status !== "unknown") {
      throw new HttpError(ERROR_CODES.BACKUP_NOT_ALLOWED, localized(loc("这个包的签名状态不需要、也不允许这样确认", "This package's signature state doesn't need, and doesn't allow, that kind of confirmation")), null);
    }
    if (confirmedFingerprint.trim().toLowerCase() !== verdict.fingerprint.toLowerCase()) {
      throw new HttpError(
        ERROR_CODES.BACKUP_NOT_ALLOWED,
        localized(loc("你确认的指纹和包的指纹不一致", "The fingerprint you confirmed doesn't match the package's")),
        localized(loc(`包的指纹是 ${verdict.fingerprint}。去源机器的备份页核对本机指纹，对得上再确认。`, `The package fingerprint is ${verdict.fingerprint}. Compare it with the local fingerprint on the source machine's backup page, and confirm only if they match.`)),
      );
    }
    const record = this.load();
    record.trusted.push({
      fingerprint: verdict.fingerprint,
      public_key_pem: verdict.public_key_pem,
      label,
      trusted_at: this.now(),
    });
    this.save(record);
  }
}
