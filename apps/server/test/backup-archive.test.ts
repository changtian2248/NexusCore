import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after, describe, it } from "node:test";
import { ERROR_CODES } from "@nexuscore/contracts";
import {
  parseTar,
  readArchive,
  readArchiveHeader,
  SCRYPT_PARAMS,
  tarHeader,
  tarStream,
  writeArchive,
  writeRawArchive,
  type ArchiveEntryInput,
  type BackupManifest,
} from "../src/backup/archive.js";
import { HttpError } from "../src/errors.js";

const dir = mkdtempSync(join(tmpdir(), "nexuscore-backup-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function file(name: string): string {
  return join(dir, name);
}

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function entry(path: string, data: Buffer | Readable): ArchiveEntryInput {
  const buf = Buffer.isBuffer(data) ? data : Buffer.alloc(0);
  return { path, data, size: buf.length, sha256: sha256(buf) };
}

function manifest(entries: ArchiveEntryInput[], extra: Record<string, unknown> = {}): BackupManifest {
  return {
    format_version: 1,
    created_at: "2026-12-18T00:00:00.000Z",
    ...extra,
    entries: entries.map((item) => ({ path: item.path, size: item.size, sha256: item.sha256 })),
  };
}

async function codeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    assert.ok(error instanceof HttpError, `expected HttpError, got ${(error as Error).message}`);
    return error.code;
  }
  assert.fail("expected an error");
}

async function tarBytes(items: { path: string; data: Buffer }[]): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of tarStream(
    (async function* () {
      for (const item of items) yield { path: item.path, data: item.data, size: item.data.length };
    })(),
  )) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

describe("backup archive", () => {
  it("round-trips an unencrypted archive", async () => {
    const text = Buffer.from("你好 nexus", "utf8");
    const binary = Buffer.from([0x00, 0xff, 0x10, 0x7f]);
    const empty = Buffer.alloc(0);
    const nested = Buffer.from("nested");
    const big = Buffer.alloc(1024 * 1024, 0x5a);
    const inputs = [
      entry("note.txt", text),
      entry("bin.dat", binary),
      entry("empty.dat", empty),
      entry("a/b/c.txt", nested),
      entry("big.bin", big),
    ];
    const path = file("plain.nxcbackup");
    const header = await writeArchive(path, { manifest: manifest(inputs, { preset: "light" }), entries: inputs });
    assert.equal(header.encrypted, false);
    assert.equal(readArchiveHeader(path).encrypted, false);

    const read = await readArchive(path);
    assert.equal(read.header.encrypted, false);
    assert.equal(read.manifest.preset, "light");
    assert.equal(read.entries.length, inputs.length);
    for (const [index, input] of inputs.entries()) {
      assert.equal(read.entries[index]?.path, input.path);
      assert.deepEqual(read.entries[index]?.data, Buffer.isBuffer(input.data) ? input.data : null);
    }
  });

  it("round-trips an encrypted archive without leaking plaintext", async () => {
    const secret = Buffer.from("TOP-SECRET-PAYLOAD-MARKER");
    const inputs = [entry("secret-dir/secret.txt", secret)];
    const path = file("secret.nxcbackup");
    const header = await writeArchive(path, {
      manifest: manifest(inputs),
      entries: inputs,
      password: "s3cret-pass-长密码",
    });
    assert.equal(header.encrypted, true);
    assert.deepEqual(header.kdf, { name: "scrypt", ...SCRYPT_PARAMS });
    assert.equal(typeof header.salt, "string");
    assert.equal(typeof header.nonce, "string");

    const raw = readFileSync(path);
    assert.equal(raw.includes(Buffer.from("TOP-SECRET-PAYLOAD-MARKER")), false);
    assert.equal(raw.includes(Buffer.from("secret-dir/secret.txt")), false);
    assert.equal(readArchiveHeader(path).encrypted, true);

    const read = await readArchive(path, { password: "s3cret-pass-长密码" });
    assert.deepEqual(read.entries[0]?.data, secret);
    assert.equal(read.manifest.entries[0]?.sha256, inputs[0]?.sha256);
  });

  it("rejects a missing, wrong, or weak password", async () => {
    const inputs = [entry("a.txt", Buffer.from("x"))];
    const path = file("locked.nxcbackup");
    await writeArchive(path, { manifest: manifest(inputs), entries: inputs, password: "correct-password" });
    assert.equal(
      await codeOf(() => readArchive(path)),
      ERROR_CODES.BACKUP_PASSWORD_REQUIRED,
    );
    assert.equal(
      await codeOf(() => readArchive(path, { password: "wrong-password" })),
      ERROR_CODES.BACKUP_DECRYPT_FAILED,
    );
    assert.equal(
      await codeOf(() => writeArchive(file("weak.nxcbackup"), { manifest: manifest([]), entries: [], password: "short" })),
      ERROR_CODES.BACKUP_WEAK_PASSWORD,
    );
  });

  it("detects tampering of ciphertext, header, gzip body, and payload bytes", async () => {
    const inputs = [entry("a.txt", Buffer.from("untampered-payload"))];
    const enc = file("tamper-enc.nxcbackup");
    await writeArchive(enc, { manifest: manifest(inputs), entries: inputs, password: "correct-password" });
    const raw = readFileSync(enc);
    const headerLen = raw.readUInt32BE(5);
    const bodyStart = 9 + headerLen;
    raw[bodyStart] = (raw[bodyStart] ?? 0) ^ 0xff;
    writeFileSync(enc, raw);
    assert.equal(await codeOf(() => readArchive(enc, { password: "correct-password" })), ERROR_CODES.BACKUP_DECRYPT_FAILED);

    const enc2 = file("tamper-aad.nxcbackup");
    await writeArchive(enc2, { manifest: manifest(inputs), entries: inputs, password: "correct-password" });
    const raw2 = readFileSync(enc2);
    const json = raw2.subarray(9, 9 + raw2.readUInt32BE(5)).toString("utf8");
    const flipped = json.replace("2026", "2027");
    assert.equal(flipped.length, json.length);
    raw2.set(Buffer.from(flipped, "utf8"), 9);
    writeFileSync(enc2, raw2);
    assert.equal(await codeOf(() => readArchive(enc2, { password: "correct-password" })), ERROR_CODES.BACKUP_DECRYPT_FAILED);

    const plain = file("tamper-plain.nxcbackup");
    await writeArchive(plain, { manifest: manifest(inputs), entries: inputs });
    const plainRaw = readFileSync(plain);
    const plainBody = 9 + plainRaw.readUInt32BE(5);
    const mid = Math.floor((plainBody + plainRaw.length) / 2);
    plainRaw[mid] = (plainRaw[mid] ?? 0) ^ 0xff;
    writeFileSync(plain, plainRaw);
    assert.equal(await codeOf(() => readArchive(plain)), ERROR_CODES.BACKUP_CORRUPT);

    const swapped = file("tamper-hash.nxcbackup");
    await writeArchive(swapped, { manifest: manifest(inputs), entries: inputs });
    const swappedRaw = readFileSync(swapped);
    const swappedBody = 9 + swappedRaw.readUInt32BE(5);
    const inflated = gunzipSync(swappedRaw.subarray(swappedBody));
    const marker = Buffer.from("untampered-payload");
    const at = inflated.indexOf(marker);
    assert.ok(at >= 0);
    inflated[at] = (inflated[at] ?? 0) ^ 0xff;
    writeFileSync(swapped, Buffer.concat([swappedRaw.subarray(0, swappedBody), gzipSync(inflated)]));
    assert.equal(await codeOf(() => readArchive(swapped)), ERROR_CODES.BACKUP_CORRUPT);
  });

  it("rejects unsafe paths on write and on read", async () => {
    for (const bad of ["../evil.txt", "/abs.txt", "a\\b.txt"]) {
      const target = file(`bad-${bad.replace(/[^a-z]/gi, "")}.nxcbackup`);
      const inputs = [entry(bad, Buffer.from("nope"))];
      const code = await codeOf(() => writeArchive(target, { manifest: manifest(inputs), entries: inputs }));
      assert.equal(code, ERROR_CODES.BACKUP_CORRUPT);
      assert.throws(() => readFileSync(target));
    }

    const evil = Buffer.from("owned");
    const crafted = await tarBytes([
      { path: "manifest.json", data: Buffer.from(JSON.stringify(manifest([entry("../evil.txt", evil)]))) },
      { path: "payload/../evil.txt", data: evil },
    ]);
    const craftedPath = file("crafted.nxcbackup");
    await writeRawArchive(craftedPath, crafted);
    assert.equal(await codeOf(() => readArchive(craftedPath)), ERROR_CODES.BACKUP_CORRUPT);

    const dup = Buffer.from("{}");
    const dupManifest = {
      format_version: 1,
      created_at: "2026-12-18T00:00:00.000Z",
      entries: [
        { path: "a.txt", size: 2, sha256: sha256(Buffer.from("{}")) },
        { path: "a.txt", size: 2, sha256: sha256(Buffer.from("{}")) },
      ],
    };
    const dupTar = await tarBytes([
      { path: "manifest.json", data: Buffer.from(JSON.stringify(dupManifest)) },
      { path: "payload/a.txt", data: dup },
    ]);
    const dupPath = file("dup.nxcbackup");
    await writeRawArchive(dupPath, dupTar);
    assert.equal(await codeOf(() => readArchive(dupPath)), ERROR_CODES.BACKUP_CORRUPT);
    assert.ok(parseTar(dupTar).length >= 1);
    assert.equal(tarHeader("a.txt", 2).length, 512);
  });

  it("accepts a streamed entry", async () => {
    const size = 2 * 1024 * 1024;
    const chunks: Buffer[] = [];
    const hash = createHash("sha256");
    for (let sent = 0; sent < size; sent += 64 * 1024) {
      const chunk = Buffer.alloc(Math.min(64 * 1024, size - sent), sent & 0xff);
      chunks.push(chunk);
      hash.update(chunk);
    }
    const input: ArchiveEntryInput = {
      path: "stream.bin",
      data: Readable.from(chunks),
      size,
      sha256: hash.digest("hex"),
    };
    const path = file("stream.nxcbackup");
    await writeArchive(path, { manifest: manifest([input]), entries: [input] });
    const read = await readArchive(path);
    assert.equal(read.entries[0]?.data.length, size);
    assert.equal(sha256(read.entries[0]?.data ?? Buffer.alloc(0)), input.sha256);
  });

  it("round-trips an archive with no entries", async () => {
    const path = file("empty.nxcbackup");
    await writeArchive(path, { manifest: manifest([]), entries: [] });
    const read = await readArchive(path);
    assert.deepEqual(read.entries, []);
    assert.deepEqual(read.manifest.entries, []);
  });
});
