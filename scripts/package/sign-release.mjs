#!/usr/bin/env node
/**
 * 8.4：发布包签名与验签工具（Node 内置 Ed25519，零外部依赖）。
 *
 * 与 SHA256SUMS 的区别：SHA256SUMS 只防传输损坏；Ed25519 分离签名（.sig）
 * 在发布私钥妥善保管的前提下，可验证制品确实来自官方构建者且未被篡改。
 *
 * 用法：
 *   node scripts/package/sign-release.mjs keygen <out-dir>
 *   node scripts/package/sign-release.mjs sign <private-pem> <file> [more-files...]
 *   node scripts/package/sign-release.mjs verify <public-pem> <file> [more-files...]
 *
 * 注：切勿把正式私钥提交到仓库或放在普通工作目录；本脚本不读取 ~/.nexuscore-secrets。
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

function fingerprintOf(publicPem) {
  const der = createPublicKey(publicPem).export({ type: "spki", format: "der" });
  return createHash("sha256").update(der).digest("hex").slice(0, 16);
}

const [cmd, ...args] = process.argv.slice(2);

if (cmd === "keygen") {
  const outDir = args[0];
  if (!outDir) {
    console.error("usage: sign-release.mjs keygen <out-dir>");
    process.exit(2);
  }
  mkdirSync(outDir, { recursive: true });
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const privPem = privateKey.export({ type: "pkcs8", format: "pem" });
  const pubPem = publicKey.export({ type: "spki", format: "pem" });
  const privPath = join(outDir, "release-ed25519.key");
  const pubPath = join(outDir, "release-ed25519.pub");
  writeFileSync(privPath, privPem, "utf8");
  chmodSync(privPath, 0o600);
  writeFileSync(pubPath, pubPem, "utf8");
  console.log(JSON.stringify({ public_key: pubPath, private_key: privPath, fingerprint: fingerprintOf(pubPem) }));
} else if (cmd === "sign") {
  const [privPath, ...files] = args;
  if (!privPath || files.length === 0) {
    console.error("usage: sign-release.mjs sign <private-pem> <file>...");
    process.exit(2);
  }
  const privKey = createPrivateKey(readFileSync(privPath, "utf8"));
  const pubPem = createPublicKey(privKey).export({ type: "spki", format: "pem" });
  const fp = fingerprintOf(pubPem);
  const results = [];
  for (const file of files) {
    const data = readFileSync(file);
    const sha256 = createHash("sha256").update(data).digest("hex");
    const sig = sign(null, data, privKey).toString("base64");
    const sigPath = `${file}.sig.json`;
    writeFileSync(
      sigPath,
      JSON.stringify(
        {
          algorithm: "ed25519",
          file: basename(file),
          size_bytes: data.length,
          sha256,
          signer_fingerprint: fp,
          signature_base64: sig,
          signed_at: new Date().toISOString(),
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    results.push({ file, sig: sigPath, sha256, signer_fingerprint: fp });
  }
  console.log(JSON.stringify({ ok: true, signed: results }));
} else if (cmd === "verify") {
  const [pubPath, ...files] = args;
  if (!pubPath || files.length === 0) {
    console.error("usage: sign-release.mjs verify <public-pem> <file>...");
    process.exit(2);
  }
  const pubPem = readFileSync(pubPath, "utf8");
  const pubKey = createPublicKey(pubPem);
  const expectedFp = fingerprintOf(pubPem);
  let failed = false;
  const results = [];
  for (const file of files) {
    const sigPath = `${file}.sig.json`;
    const meta = JSON.parse(readFileSync(sigPath, "utf8"));
    const data = readFileSync(file);
    const sha256 = createHash("sha256").update(data).digest("hex");
    const sigOk =
      meta.algorithm === "ed25519" &&
      meta.sha256 === sha256 &&
      meta.signer_fingerprint === expectedFp &&
      verify(null, data, pubKey, Buffer.from(meta.signature_base64, "base64"));
    if (!sigOk) failed = true;
    results.push({ file, ok: sigOk, sha256, signer_fingerprint: meta.signer_fingerprint });
  }
  console.log(JSON.stringify({ ok: !failed, results }));
  if (failed) process.exit(1);
} else {
  console.error("usage: sign-release.mjs <keygen|sign|verify> ...");
  process.exit(2);
}
