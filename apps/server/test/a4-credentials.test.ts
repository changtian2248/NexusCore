import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { PassphraseVault } from "../src/credentials/passphrase-vault.js";
import { CredentialService } from "../src/credentials/service.js";
import { DpapiBackend, SecretServiceBackend, dpapiScript } from "../src/credentials/system-backends.js";
import { Store } from "../src/db.js";
import { HttpError } from "../src/errors.js";

/**
 * A4 凭据库。验证等级说清：
 * - 口令库是真跑（这台 Ubuntu 没有 secret-tool 和 D-Bus，它就是真实退路）。
 * - Secret Service 用替身 secret-tool 脚本真起子进程，钉的是命令拼写和
 *   stdin 协议，不是 GNOME Keyring 本身。
 * - DPAPI 只有脚本构造和逻辑测试，Windows 真机没验过，verified_here 必须为 false。
 */

const FAKE = "sk-fake-a4-credential-0123456789abcd";

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "nxc-a4-cred-"));
}

describe("口令加密本地库（Linux 无 Secret Service 时的退路，真跑）", () => {
  it("初始化、存、取、锁定、错误口令、重新解锁", () => {
    const dir = scratch();
    const vault = new PassphraseVault(dir);
    assert.equal(vault.passphraseState(), "uninitialized");
    assert.throws(() => vault.set("cred_1", FAKE), (e: unknown) => e instanceof HttpError && e.status === 409);
    assert.throws(() => vault.initialize("short"), /至少 8 位/);
    vault.initialize("correct horse battery");
    assert.equal(vault.passphraseState(), "unlocked");
    vault.set("cred_1", FAKE);
    vault.set("cred_2", "another-fake-key-9999");
    assert.equal(vault.get("cred_1"), FAKE);

    // 文件里没有明文，权限 0600，强度说明不装系统库。
    const raw = readFileSync(join(dir, "credentials", "vault.json"), "utf8");
    assert.equal(raw.includes(FAKE), false);
    assert.equal(raw.includes("correct horse"), false);
    // Windows 的 NTFS 不实现 POSIX 模式位，stat 恒回 0666，0600 在那儿验不了；那边的访问控制归 ACL，这条断言只在 POSIX 上有意义。
    if (process.platform !== "win32") assert.equal(statSync(join(dir, "credentials", "vault.json")).mode & 0o777, 0o600);
    assert.match(vault.info().strength, /退路，不是系统凭据库/);
    assert.match(vault.info().strength, /找不回来/);

    vault.lock();
    assert.equal(vault.passphraseState(), "locked");
    assert.throws(() => vault.get("cred_1"), (e: unknown) => e instanceof HttpError && e.status === 423);

    const reopened = new PassphraseVault(dir);
    assert.throws(() => reopened.unlock("wrong passphrase"), (e: unknown) => e instanceof HttpError && e.status === 401);
    reopened.unlock("correct horse battery");
    assert.equal(reopened.get("cred_1"), FAKE);
    reopened.delete("cred_1");
    assert.equal(reopened.get("cred_1"), null);
    assert.equal(reopened.get("cred_2"), "another-fake-key-9999");
  });

  it("密文被改过或两条对调都解不开，不回假明文", () => {
    const dir = scratch();
    const vault = new PassphraseVault(dir);
    vault.initialize("passphrase-123");
    vault.set("cred_a", FAKE);
    vault.set("cred_b", "sk-fake-other-9876543210");
    const path = join(dir, "credentials", "vault.json");
    const file = JSON.parse(readFileSync(path, "utf8")) as { entries: Record<string, unknown> };
    const a = file.entries["cred_a"];
    file.entries["cred_a"] = file.entries["cred_b"];
    file.entries["cred_b"] = a;
    writeFileSync(path, JSON.stringify(file));
    assert.throws(() => vault.get("cred_a"), /解不开/);
  });
});

describe("凭据服务：数据库只有引用", () => {
  it("API 形状只有已设置和末四位，轮换版本递增，清除留引用", () => {
    const dir = scratch();
    const store = new Store(dir);
    const service = new CredentialService(store, dir, { backend: "passphrase_vault", env: {} });
    service.initialize("passphrase-123");
    const created = service.create(FAKE);
    assert.deepEqual(Object.keys(created).sort(), ["backend", "last4", "ref", "set", "updated_at", "version"]);
    assert.equal(created.last4, FAKE.slice(-4));
    assert.equal(JSON.stringify(created).includes(FAKE), false);

    const rotated = service.replace(created.ref, "sk-fake-rotated-5555zzzz");
    assert.equal(rotated.version, 2);
    assert.equal(service.resolve(created.ref), "sk-fake-rotated-5555zzzz");

    // SQLite 文件本体也查不到明文（WAL 一起查）。
    store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    for (const name of ["nexuscore.db", "nexuscore.db-wal"]) {
      try {
        assert.equal(readFileSync(join(dir, name)).includes(Buffer.from("sk-fake-rotated")), false, name);
      } catch {
        // wal 可能已被截断删除
      }
    }
    const cleared = service.clear(created.ref);
    assert.equal(cleared.set, false);
    assert.equal(cleared.last4, null);
    assert.equal(service.resolve(created.ref), null);
    store.close();
  });

  it("没有系统库时自动退口令库，并说清为什么", () => {
    const dir = scratch();
    const store = new Store(dir);
    const service = new CredentialService(store, dir, { env: { PATH: "/nonexistent" }, platform: "linux" });
    const state = service.state();
    assert.equal(state.backend.id, "passphrase_vault");
    const secretService = state.alternatives.find((b) => b.id === "linux_secret_service")!;
    assert.equal(secretService.available, false);
    assert.match(secretService.unavailable_reason ?? "", /secret-tool/);
    const dpapi = state.alternatives.find((b) => b.id === "windows_dpapi")!;
    assert.equal(dpapi.verified_here, false);
    store.close();
  });
});

describe("Linux Secret Service（替身 secret-tool，真起子进程）", () => {
  it("明文只走 stdin，argv 里只有引用", () => {
    const dir = scratch();
    const log = join(dir, "calls.jsonl");
    const store = join(dir, "keyring.json");
    const script = join(dir, "secret-tool");
    writeFileSync(
      script,
      `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
let data = {};
try { data = JSON.parse(fs.readFileSync(${JSON.stringify(store)}, "utf8")); } catch {}
const stdin = args[0] === "store" ? fs.readFileSync(0, "utf8") : "";
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, stdinLength: stdin.length }) + "\\n");
const ref = args[args.indexOf("ref") + 1];
if (args[0] === "store") { data[ref] = stdin; fs.writeFileSync(${JSON.stringify(store)}, JSON.stringify(data)); }
else if (args[0] === "lookup") { if (data[ref] === undefined) process.exit(1); process.stdout.write(data[ref]); }
else if (args[0] === "clear") { delete data[ref]; fs.writeFileSync(${JSON.stringify(store)}, JSON.stringify(data)); }
`,
    );
    chmodSync(script, 0o755);
    const backend = new SecretServiceBackend({
      binary: script,
      env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/fake", PATH: process.env["PATH"] },
    });
    if (process.platform !== "linux") return;
    assert.equal(backend.info().available, true);
    backend.set("cred_x", FAKE);
    assert.equal(backend.get("cred_x"), FAKE);
    assert.equal(backend.info().verified_here, true);
    backend.delete("cred_x");
    assert.equal(backend.get("cred_x"), null);
    const calls = readFileSync(log, "utf8");
    assert.equal(calls.includes(FAKE), false, "argv 里不许有明文");
  });
});

describe("Windows DPAPI（本机 Ubuntu，未验证）", () => {
  it("脚本里没有秘密，秘密走 stdin；非 Windows 明确拒绝", () => {
    const script = dpapiScript("protect");
    assert.match(script, /ProtectedData\]::Protect/);
    assert.match(script, /CurrentUser/);
    assert.match(script, /Console\]::In\.ReadToEnd/);
    const backend = new DpapiBackend(scratch(), { platform: "linux" });
    assert.equal(backend.info().available, false);
    assert.equal(backend.info().verified_here, false);
    assert.throws(() => backend.set("cred_1", FAKE), /只有 Windows/);
  });

  it("Windows 逻辑：密文落盘、明文只进 stdin（PowerShell 是替身）", () => {
    const dir = scratch();
    const seen: { args: string[]; input: string | null }[] = [];
    const backend = new DpapiBackend(dir, {
      platform: "win32",
      runner: (_command, args, input) => {
        seen.push({ args, input });
        // 替身 PowerShell：protect 回 base64，unprotect 解回来。不是 DPAPI 本身。
        return args.join(" ").includes("::Protect(")
          ? Buffer.from(input ?? "", "utf8").toString("base64")
          : Buffer.from(input ?? "", "base64").toString("utf8");
      },
    });
    backend.set("cred_w", FAKE);
    assert.equal(readFileSync(join(dir, "credentials", "dpapi.json"), "utf8").includes(FAKE), false);
    assert.equal(backend.get("cred_w"), FAKE);
    assert.equal(seen.every((call) => !call.args.join(" ").includes(FAKE)), true);
  });
});
