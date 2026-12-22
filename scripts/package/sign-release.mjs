#!/usr/bin/env node
/**
 * 8.4 / 阶段 9：正式发布包与更新包签名/验签工具（Node 内置 Ed25519，零外部依赖）。
 *
 * 与 SHA256SUMS 的区别：SHA256SUMS 只防传输损坏；Ed25519 分离签名（.sig.json）
 * 和签名更新清单（update-manifest.json）在发布私钥妥善保管的前提下，可验证
 * 安装包与更新包确实来自官方构建者且未被篡改。
 *
 * 用法：
 *   node scripts/package/sign-release.mjs keygen <out-dir>
 *   node scripts/package/sign-release.mjs fingerprint <public-pem>
 *   node scripts/package/sign-release.mjs sign <private-pem|--private-key-env=VAR> <file> [more-files...]
 *   node scripts/package/sign-release.mjs verify <public-pem> <file> [more-files...]
 *   node scripts/package/sign-release.mjs sign-release --dir <dist-dir> --version <ver> --platform <plat> \
 *     [--commit <sha>] [--channel <stable|beta>] (--private-key <pem> | --private-key-env <VAR>)
 *   node scripts/package/sign-release.mjs verify-release --dir <dist-dir> --public-key <pub-pem> [--manifest <file>]
 *
 * 安全硬规矩：
 *   - 绝不在 stdout/stderr/签名文件里输出私钥内容。
 *   - keygen 拒绝在 git 工作树内生成私钥，防止误提交。
 *   - 本脚本不主动读取 ~/.nexuscore-secrets；CI 通过环境变量传入 Secret，本地离线传路径。
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const UPDATE_MANIFEST_SCHEMA = "nexuscore.update_manifest.v1";
const ARTIFACT_EXTS = [".deb", ".AppImage", ".exe", ".zip", ".tar.gz", ".tgz", ".dmg", ".msi"];

function spkiDerOf(publicPem) {
  return createPublicKey(publicPem).export({ type: "spki", format: "der" });
}

function spkiHashOf(publicPem) {
  return createHash("sha256").update(spkiDerOf(publicPem)).digest("hex");
}

function fingerprintOf(publicPem) {
  return spkiHashOf(publicPem).slice(0, 16);
}

function insideGitWorktree(targetDir) {
  let cur = resolve(targetDir);
  for (;;) {
    if (existsSync(join(cur, ".git"))) return true;
    const parent = dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

function loadPrivateKey(spec) {
  if (spec.envVar) {
    const raw = process.env[spec.envVar];
    if (!raw || raw.trim().length === 0) {
      throw new Error(`Private key environment variable ${spec.envVar} is empty or unset`);
    }
    const normalized = raw.includes("\\n") && !raw.includes("\n") ? raw.replace(/\\n/g, "\n") : raw;
    return createPrivateKey(normalized);
  }
  return createPrivateKey(readFileSync(spec.file, "utf8"));
}

function parseFlags(rest) {
  const flags = {};
  for (let i = 0; i < rest.length; i += 1) {
    const tok = rest[i];
    if (!tok.startsWith("--")) continue;
    const eq = tok.indexOf("=");
    if (eq !== -1) {
      flags[tok.slice(2, eq)] = tok.slice(eq + 1);
    } else if (i + 1 < rest.length && !rest[i + 1].startsWith("--")) {
      flags[tok.slice(2)] = rest[i + 1];
      i += 1;
    } else {
      flags[tok.slice(2)] = "true";
    }
  }
  return flags;
}

function artifactKind(name) {
  const lower = name.toLowerCase();
  if (name === "SHA256SUMS") return "checksums";
  if (lower.includes("update") || lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) return "update";
  if (lower.includes("portable") || lower.endsWith(".zip")) return "portable";
  return "installer";
}

function listReleaseArtifacts(dir) {
  return readdirSync(dir)
    .filter((name) => {
      if (name === "update-manifest.json" || name === "update-manifest.json.sig.json" || name.endsWith(".sig.json")) {
        return false;
      }
      const full = join(dir, name);
      if (!statSync(full).isFile()) return false;
      return ARTIFACT_EXTS.some((ext) => name.endsWith(ext));
    })
    .sort();
}

function canonicalJson(obj) {
  const sorted = {};
  for (const key of Object.keys(obj).sort()) {
    if (key === "ed25519_signature_base64") continue;
    sorted[key] = obj[key];
  }
  return JSON.stringify(sorted);
}

function signFile(privKey, fp, filePath) {
  const data = readFileSync(filePath);
  const sha256 = createHash("sha256").update(data).digest("hex");
  const sig = sign(null, data, privKey).toString("base64");
  const sigPath = `${filePath}.sig.json`;
  const meta = {
    algorithm: "ed25519",
    file: basename(filePath),
    size_bytes: data.length,
    sha256,
    signer_fingerprint: fp,
    signature_base64: sig,
    signed_at: new Date().toISOString(),
  };
  writeFileSync(sigPath, JSON.stringify(meta, null, 2) + "\n", "utf8");
  return { file: filePath, name: basename(filePath), sig: sigPath, size_bytes: data.length, sha256, signer_fingerprint: fp };
}

function verifyFile(pubKey, expectedFp, filePath) {
  const sigPath = `${filePath}.sig.json`;
  if (!existsSync(filePath)) {
    return { file: filePath, name: basename(filePath), ok: false, reason: "artifact_missing" };
  }
  if (!existsSync(sigPath)) {
    return { file: filePath, name: basename(filePath), ok: false, reason: "signature_missing" };
  }
  const meta = JSON.parse(readFileSync(sigPath, "utf8"));
  const data = readFileSync(filePath);
  const sha256 = createHash("sha256").update(data).digest("hex");
  const algoOk = meta.algorithm === "ed25519";
  const nameOk = meta.file === basename(filePath);
  const sizeOk = meta.size_bytes === data.length;
  const hashOk = meta.sha256 === sha256;
  const fpOk = meta.signer_fingerprint === expectedFp;
  let sigOk = false;
  try {
    sigOk = verify(null, data, pubKey, Buffer.from(String(meta.signature_base64 ?? ""), "base64"));
  } catch {
    sigOk = false;
  }
  const ok = algoOk && nameOk && sizeOk && hashOk && fpOk && sigOk;
  const reason = ok
    ? "ok"
    : !algoOk
      ? "algorithm_mismatch"
      : !nameOk
        ? "filename_mismatch"
        : !sizeOk
          ? "size_mismatch"
          : !hashOk
            ? "sha256_mismatch"
            : !fpOk
              ? "fingerprint_mismatch"
              : "signature_invalid";
  return { file: filePath, name: basename(filePath), ok, reason, sha256, signer_fingerprint: meta.signer_fingerprint };
}

const [cmd, ...args] = process.argv.slice(2);

if (cmd === "keygen") {
  const outDir = args[0];
  if (!outDir) {
    console.error("usage: sign-release.mjs keygen <out-dir>");
    process.exit(2);
  }
  const resolvedOut = resolve(outDir);
  if (insideGitWorktree(resolvedOut)) {
    console.error(`Refusing to generate a release private key inside a git worktree: ${resolvedOut}`);
    process.exit(2);
  }
  mkdirSync(resolvedOut, { recursive: true, mode: 0o700 });
  try { chmodSync(resolvedOut, 0o700); } catch { /* Windows best-effort */ }
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const privPem = privateKey.export({ type: "pkcs8", format: "pem" });
  const pubPem = publicKey.export({ type: "spki", format: "pem" });
  const privPath = join(resolvedOut, "release-ed25519.key");
  const pubPath = join(resolvedOut, "release-ed25519.pub");
  if (existsSync(privPath) || existsSync(pubPath)) {
    console.error(`Refusing to overwrite existing release keypair in ${resolvedOut}`);
    process.exit(2);
  }
  writeFileSync(privPath, privPem, { encoding: "utf8", mode: 0o600, flag: "wx" });
  try { chmodSync(privPath, 0o600); } catch { /* Windows best-effort */ }
  writeFileSync(pubPath, pubPem, { encoding: "utf8", mode: 0o644, flag: "wx" });
  console.log(
    JSON.stringify({
      algorithm: "ed25519",
      public_key: pubPath,
      private_key: privPath,
      fingerprint: fingerprintOf(pubPem),
      sha256_spki: spkiHashOf(pubPem),
    }),
  );
} else if (cmd === "fingerprint") {
  const pubPath = args[0];
  if (!pubPath) {
    console.error("usage: sign-release.mjs fingerprint <public-pem>");
    process.exit(2);
  }
  const pubPem = readFileSync(pubPath, "utf8");
  console.log(
    JSON.stringify({
      algorithm: "ed25519",
      fingerprint: fingerprintOf(pubPem),
      sha256_spki: spkiHashOf(pubPem),
    }),
  );
} else if (cmd === "sign") {
  const [privSpecRaw, ...files] = args;
  if (!privSpecRaw || files.length === 0) {
    console.error("usage: sign-release.mjs sign <private-pem|--private-key-env=VAR> <file>...");
    process.exit(2);
  }
  const privKey = privSpecRaw.startsWith("--private-key-env=")
    ? loadPrivateKey({ envVar: privSpecRaw.slice("--private-key-env=".length) })
    : loadPrivateKey({ file: privSpecRaw });
  const pubPem = createPublicKey(privKey).export({ type: "spki", format: "pem" });
  const fp = fingerprintOf(pubPem);
  const results = files.map((file) => signFile(privKey, fp, file));
  console.log(JSON.stringify({ ok: true, signer_fingerprint: fp, signed: results }));
} else if (cmd === "verify") {
  const [pubPath, ...files] = args;
  if (!pubPath || files.length === 0) {
    console.error("usage: sign-release.mjs verify <public-pem> <file>...");
    process.exit(2);
  }
  const pubPem = readFileSync(pubPath, "utf8");
  const pubKey = createPublicKey(pubPem);
  const expectedFp = fingerprintOf(pubPem);
  const results = files.map((file) => verifyFile(pubKey, expectedFp, file));
  const ok = results.every((r) => r.ok);
  console.log(JSON.stringify({ ok, expected_fingerprint: expectedFp, results }));
  if (!ok) process.exit(1);
} else if (cmd === "sign-release") {
  const flags = parseFlags(args);
  const distDir = flags["dir"];
  const version = flags["version"];
  const platform = flags["platform"];
  const commit = flags["commit"] ?? "unknown";
  const channel = flags["channel"] ?? "stable";
  if (!distDir || !version || !platform || (!flags["private-key"] && !flags["private-key-env"])) {
    console.error(
      "usage: sign-release.mjs sign-release --dir <dist-dir> --version <ver> --platform <plat> [--commit <sha>] [--channel <stable|beta>] (--private-key <pem> | --private-key-env <VAR>)",
    );
    process.exit(2);
  }
  const resolvedDir = resolve(distDir);
  const privKey = flags["private-key-env"]
    ? loadPrivateKey({ envVar: flags["private-key-env"] })
    : loadPrivateKey({ file: flags["private-key"] });
  const pubPem = createPublicKey(privKey).export({ type: "spki", format: "pem" });
  const pubKey = createPublicKey(pubPem);
  const fp = fingerprintOf(pubPem);

  const artifacts = listReleaseArtifacts(resolvedDir);
  if (artifacts.length === 0) {
    console.error(`No release artifacts found in ${resolvedDir}`);
    process.exit(1);
  }

  // 生成确定性 SHA256SUMS（LF 行尾，文件名排序）。
  const shaLines = artifacts.map((name) => {
    const hash = createHash("sha256").update(readFileSync(join(resolvedDir, name))).digest("hex");
    return `${hash}  ${name}`;
  });
  const sumsPath = join(resolvedDir, "SHA256SUMS");
  writeFileSync(sumsPath, shaLines.join("\n") + "\n", "utf8");

  const signedEntries = [];
  for (const name of [...artifacts, "SHA256SUMS"]) {
    const info = signFile(privKey, fp, join(resolvedDir, name));
    signedEntries.push({
      file: name,
      kind: artifactKind(name),
      size_bytes: info.size_bytes,
      sha256: info.sha256,
      sig_file: `${name}.sig.json`,
    });
  }

  const manifestPayload = {
    schema: UPDATE_MANIFEST_SCHEMA,
    version,
    platform,
    commit,
    channel,
    built_at: new Date().toISOString(),
    signer_fingerprint: fp,
    artifacts: signedEntries,
  };
  const manifestSig = sign(null, Buffer.from(canonicalJson(manifestPayload), "utf8"), privKey).toString("base64");
  const manifest = { ...manifestPayload, ed25519_signature_base64: manifestSig };
  const manifestPath = flags["manifest"] ? resolve(flags["manifest"]) : join(resolvedDir, "update-manifest.json");
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");

  // 立即用派生公钥自验一遍，确保发布目录产出的签名全部可验。
  const checks = [...artifacts, "SHA256SUMS"].map((name) => verifyFile(pubKey, fp, join(resolvedDir, name)));
  const manifestVerified = verify(
    null,
    Buffer.from(canonicalJson(manifest), "utf8"),
    pubKey,
    Buffer.from(manifest.ed25519_signature_base64, "base64"),
  );
  if (!manifestVerified || !checks.every((c) => c.ok)) {
    console.error("Self-verification failed after signing");
    process.exit(1);
  }
  console.log(
    JSON.stringify({
      ok: true,
      manifest: manifestPath,
      signer_fingerprint: fp,
      artifacts_signed: signedEntries.length,
      self_verified: true,
    }),
  );
} else if (cmd === "verify-release") {
  const flags = parseFlags(args);
  const distDir = flags["dir"];
  const pubPath = flags["public-key"];
  if (!distDir || !pubPath) {
    console.error("usage: sign-release.mjs verify-release --dir <dist-dir> --public-key <pub-pem> [--manifest <file>]");
    process.exit(2);
  }
  const resolvedDir = resolve(distDir);
  const manifestPath = flags["manifest"] ? resolve(flags["manifest"]) : join(resolvedDir, "update-manifest.json");
  if (!existsSync(manifestPath)) {
    console.log(JSON.stringify({ ok: false, reason: "manifest_missing", manifest: manifestPath }));
    process.exit(1);
  }
  const pubPem = readFileSync(pubPath, "utf8");
  const pubKey = createPublicKey(pubPem);
  const expectedFp = fingerprintOf(pubPem);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));

  const checks = [];
  const schemaOk = manifest.schema === UPDATE_MANIFEST_SCHEMA;
  const fpOk = manifest.signer_fingerprint === expectedFp;
  let manifestSigOk = false;
  try {
    manifestSigOk = verify(
      null,
      Buffer.from(canonicalJson(manifest), "utf8"),
      pubKey,
      Buffer.from(String(manifest.ed25519_signature_base64 ?? ""), "base64"),
    );
  } catch {
    manifestSigOk = false;
  }
  checks.push({
    target: "update-manifest.json",
    ok: schemaOk && fpOk && manifestSigOk,
    reason: !schemaOk ? "schema_mismatch" : !fpOk ? "fingerprint_mismatch" : manifestSigOk ? "ok" : "signature_invalid",
  });

  // 逐条验证清单中的制品及 .sig.json，防止只替换清单里记录但未签名的文件。
  const listedArtifacts = Array.isArray(manifest.artifacts) ? manifest.artifacts : [];
  let hasSums = false;
  for (const entry of listedArtifacts) {
    if (entry.file === "SHA256SUMS") hasSums = true;
    const fileRes = verifyFile(pubKey, expectedFp, join(resolvedDir, entry.file));
    const matchManifest =
      fileRes.ok &&
      entry.sha256 === fileRes.sha256 &&
      existsSync(join(resolvedDir, entry.file)) &&
      statSync(join(resolvedDir, entry.file)).size === entry.size_bytes;
    checks.push({
      target: entry.file,
      kind: entry.kind ?? artifactKind(entry.file),
      ok: matchManifest,
      reason: fileRes.ok ? (matchManifest ? "ok" : "manifest_hash_or_size_mismatch") : fileRes.reason,
    });
  }
  if (!hasSums) {
    checks.push({ target: "SHA256SUMS", ok: false, reason: "checksums_missing_from_manifest" });
  }

  // 核验 SHA256SUMS 每一行与磁盘真实哈希一致。
  const sumsPath = join(resolvedDir, "SHA256SUMS");
  if (existsSync(sumsPath)) {
    const lines = readFileSync(sumsPath, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const listedNames = new Set(listedArtifacts.map((a) => a.file));
    for (const line of lines) {
      const m = /^([a-f0-9]{64})\s+\*?(.+)$/.exec(line);
      if (!m) {
        checks.push({ target: `SHA256SUMS:${line.slice(0, 24)}`, ok: false, reason: "malformed_checksum_line" });
        continue;
      }
      const [, expectedHash, name] = m;
      const targetPath = join(resolvedDir, name);
      if (!existsSync(targetPath)) {
        checks.push({ target: `SHA256SUMS:${name}`, ok: false, reason: "artifact_missing" });
        continue;
      }
      const actualHash = createHash("sha256").update(readFileSync(targetPath)).digest("hex");
      checks.push({
        target: `SHA256SUMS:${name}`,
        ok: actualHash === expectedHash && listedNames.has(name),
        reason: actualHash !== expectedHash ? "sha256_mismatch" : listedNames.has(name) ? "ok" : "unlisted_artifact",
      });
    }
  } else {
    checks.push({ target: "SHA256SUMS", ok: false, reason: "checksums_file_missing" });
  }

  const ok = checks.every((c) => c.ok);
  console.log(
    JSON.stringify({
      ok,
      version: manifest.version ?? null,
      platform: manifest.platform ?? null,
      commit: manifest.commit ?? null,
      signer_fingerprint: expectedFp,
      checks,
    }),
  );
  if (!ok) process.exit(1);
} else {
  console.error("usage: sign-release.mjs <keygen|fingerprint|sign|verify|sign-release|verify-release> ...");
  process.exit(2);
}
