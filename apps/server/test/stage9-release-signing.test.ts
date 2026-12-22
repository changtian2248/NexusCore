import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const SIGN_SCRIPT = join(REPO_ROOT, "scripts/package/sign-release.mjs");
const CHECKED_IN_PUB = join(REPO_ROOT, "packaging/signing/release-ed25519.pub");
const CHECKED_IN_META = join(REPO_ROOT, "packaging/signing/release-ed25519.json");

function runSign(args: string[], env?: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [SIGN_SCRIPT, ...args], {
    encoding: "utf8",
    env: env ? { ...process.env, ...env } : process.env,
  });
}

test("Release signing: checked-in public key metadata matches fingerprint and contains no private key", () => {
  assert.equal(existsSync(CHECKED_IN_PUB), true);
  assert.equal(existsSync(CHECKED_IN_META), true);
  const pubText = readFileSync(CHECKED_IN_PUB, "utf8");
  assert.match(pubText, /BEGIN PUBLIC KEY/);
  assert.doesNotMatch(pubText, /PRIVATE KEY/);

  const meta = JSON.parse(readFileSync(CHECKED_IN_META, "utf8")) as { fingerprint: string; sha256_spki: string };
  const fpRes = runSign(["fingerprint", CHECKED_IN_PUB]);
  assert.equal(fpRes.status, 0, fpRes.stderr);
  const fp = JSON.parse(fpRes.stdout) as { fingerprint: string; sha256_spki: string };
  assert.equal(fp.fingerprint, meta.fingerprint);
  assert.equal(fp.sha256_spki, meta.sha256_spki);
});

test("Release signing: keygen refuses git worktree, end-to-end sign-release/verify-release and tamper rejection", () => {
  const work = mkdtempSync(join(tmpdir(), "nxc-sign-test-"));
  const keyDir = join(work, "keys");
  const wrongKeyDir = join(work, "wrong-keys");
  const distDir = join(work, "dist");
  mkdirSync(distDir, { recursive: true });
  try {
    // keygen 必须拒绝写入仓库内。
    const badDir = join(REPO_ROOT, "packaging/signing/_should-fail-keygen");
    const refuse = runSign(["keygen", badDir]);
    assert.equal(refuse.status, 2);
    assert.equal(existsSync(badDir), false);

    // 仓外生成主密钥与错误密钥对。
    const kg = runSign(["keygen", keyDir]);
    assert.equal(kg.status, 0, kg.stderr);
    const kgJson = JSON.parse(kg.stdout) as { public_key: string; private_key: string; fingerprint: string };
    assert.doesNotMatch(kg.stdout, /PRIVATE KEY/);
    assert.equal(existsSync(kgJson.private_key), true);
    assert.equal(existsSync(kgJson.public_key), true);

    const privPem = readFileSync(kgJson.private_key, "utf8");
    const wrongKg = runSign(["keygen", wrongKeyDir]);
    assert.equal(wrongKg.status, 0, wrongKg.stderr);
    const wrongPub = (JSON.parse(wrongKg.stdout) as { public_key: string }).public_key;

    // 准备模拟安装包与更新包。
    const installer = join(distDir, "NexusCore-0.1.0-linux-x64.deb");
    const updatePkg = join(distDir, "NexusCore-0.1.0-linux-x64-update.tar.gz");
    writeFileSync(installer, Buffer.from("fake-deb-payload-v0.1.0"));
    writeFileSync(updatePkg, Buffer.from("fake-update-tarball-v0.1.0"));

    // 通过环境变量传入私钥签名（CI 模式），确保输出不泄私钥。
    const sr = runSign(
      [
        "sign-release",
        "--dir", distDir,
        "--version", "0.1.0",
        "--platform", "linux-x64",
        "--commit", "abc1234",
        "--private-key-env", "TEST_NXC_PRIV",
      ],
      { TEST_NXC_PRIV: privPem },
    );
    assert.equal(sr.status, 0, sr.stderr);
    assert.doesNotMatch(sr.stdout + sr.stderr, /PRIVATE KEY/);
    const srJson = JSON.parse(sr.stdout) as { ok: boolean; self_verified: boolean; artifacts_signed: number; signer_fingerprint: string };
    assert.equal(srJson.ok, true);
    assert.equal(srJson.self_verified, true);
    assert.equal(srJson.artifacts_signed, 3); // installer + update + SHA256SUMS
    assert.equal(srJson.signer_fingerprint, kgJson.fingerprint);

    const manifestText = readFileSync(join(distDir, "update-manifest.json"), "utf8");
    assert.doesNotMatch(manifestText, /PRIVATE KEY/);

    // 正向整包校验。
    const vr = runSign(["verify-release", "--dir", distDir, "--public-key", kgJson.public_key]);
    assert.equal(vr.status, 0, vr.stderr);
    assert.equal((JSON.parse(vr.stdout) as { ok: boolean }).ok, true);

    // 错钥拒绝。
    const wrongVerify = runSign(["verify-release", "--dir", distDir, "--public-key", wrongPub]);
    assert.equal(wrongVerify.status, 1);
    assert.equal((JSON.parse(wrongVerify.stdout) as { ok: boolean }).ok, false);

    // 篡改安装包 1 字节 -> 拒绝。
    const origInst = readFileSync(installer);
    const badInst = Buffer.from(origInst);
    badInst[0] = (badInst[0] ?? 0) ^ 0x01;
    writeFileSync(installer, badInst);
    assert.equal(runSign(["verify-release", "--dir", distDir, "--public-key", kgJson.public_key]).status, 1);
    writeFileSync(installer, origInst);

    // 篡改更新包 1 字节 -> 拒绝。
    const origUpd = readFileSync(updatePkg);
    const badUpd = Buffer.from(origUpd);
    badUpd[badUpd.length - 1] = (badUpd[badUpd.length - 1] ?? 0) ^ 0x01;
    writeFileSync(updatePkg, badUpd);
    assert.equal(runSign(["verify-release", "--dir", distDir, "--public-key", kgJson.public_key]).status, 1);
    writeFileSync(updatePkg, origUpd);

    // 篡改 SHA256SUMS -> 拒绝。
    const sumsPath = join(distDir, "SHA256SUMS");
    const origSums = readFileSync(sumsPath, "utf8");
    writeFileSync(sumsPath, origSums + "# tampered\n");
    assert.equal(runSign(["verify-release", "--dir", distDir, "--public-key", kgJson.public_key]).status, 1);
    writeFileSync(sumsPath, origSums);

    // 篡改 update-manifest.json -> 拒绝。
    const manifestPath = join(distDir, "update-manifest.json");
    const origManifest = readFileSync(manifestPath, "utf8");
    writeFileSync(manifestPath, origManifest.replace("0.1.0", "9.9.9"));
    assert.equal(runSign(["verify-release", "--dir", distDir, "--public-key", kgJson.public_key]).status, 1);
    writeFileSync(manifestPath, origManifest);

    // 恢复后再次全绿。
    assert.equal(runSign(["verify-release", "--dir", distDir, "--public-key", kgJson.public_key]).status, 0);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
