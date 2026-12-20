import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ERROR_CODES } from "@nexuscore/contracts";
import {
  assertSafeSegment,
  deliveryFileName,
  listQuarantined,
  mailboxDir,
  quarantineDelivery,
  quarantineDir,
  readDelivery,
  repairMailbox,
  safeSegment,
  writeDelivery,
  type MailboxFile,
} from "../src/teams/mailbox.js";

const root = mkdtempSync(join(tmpdir(), "nexuscore-team-mailbox-"));
after(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Windows 上临时目录偶发被占用，不影响断言。
  }
});

function payload(over: Partial<MailboxFile> = {}): MailboxFile {
  return {
    delivery_id: "d1",
    seq: 1,
    message_id: "m1",
    from_member_id: "alice",
    kind: "dm",
    body: "你好",
    auto_reply: false,
    created_at: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

describe("mailbox 路径工具", () => {
  it("deliveryFileName 左补零 8 位", () => {
    assert.equal(deliveryFileName(1, "d1"), "00000001-d1.json");
    assert.equal(deliveryFileName(123, "d-2"), "00000123-d-2.json");
  });

  it("deliveryFileName 对非法 seq / deliveryId 抛错", () => {
    assert.throws(() => deliveryFileName(0, "d1"));
    assert.throws(() => deliveryFileName(-1, "d1"));
    assert.throws(() => deliveryFileName(1.5, "d1"));
    assert.throws(() => deliveryFileName(1, "../x"));
    assert.throws(() => deliveryFileName(1, "a/b"));
  });

  it("safeSegment 白名单", () => {
    for (const ok of ["abc", "a.b-c_1"]) assert.equal(safeSegment(ok), true, ok);
    for (const bad of ["", ".", "..", "a/b", "a\\b", "a b"]) {
      assert.equal(safeSegment(bad), false, bad);
    }
  });

  it("mailboxDir / quarantineDir 路径正确且可直接 mkdir", () => {
    const dir = mailboxDir(root, "t1", "m1");
    assert.equal(dir, join(root, "teams", "t1", "mailbox", "m1"));
    assert.equal(quarantineDir(root, "t1", "m1"), join(dir, "quarantine"));
    mkdirSync(quarantineDir(root, "t1", "m1"), { recursive: true });
    assert.equal(existsSync(quarantineDir(root, "t1", "m1")), true);
  });
});

describe("mailbox 校验与落盘", () => {
  it("assertSafeSegment 非法抛 HttpError（NXC-VALIDATION-INVALID_REQUEST）", () => {
    try {
      assertSafeSegment("../evil", "teamId");
      assert.fail("应当抛错");
    } catch (error) {
      const err = error as { code?: string; name?: string };
      assert.equal(err.name, "HttpError");
      assert.equal(err.code, ERROR_CODES.VALIDATION_INVALID_REQUEST);
      assert.equal(err.code, "NXC-VALIDATION-INVALID_REQUEST");
    }
  });

  it("writeDelivery 落盘到收件人目录、内容等价、覆盖写且无 .tmp 残留", () => {
    const fileRel = writeDelivery(root, "t2", "m2", payload());
    assert.equal(fileRel, "00000001-d1.json");
    const abs = join(mailboxDir(root, "t2", "m2"), fileRel);
    assert.equal(existsSync(abs), true);
    assert.deepEqual(JSON.parse(readFileSync(abs, "utf8")), payload());
    const fileRel2 = writeDelivery(root, "t2", "m2", payload({ body: "第二次" }));
    assert.equal(fileRel2, fileRel);
    assert.equal(JSON.parse(readFileSync(abs, "utf8")).body, "第二次");
    const names = readdirSync(mailboxDir(root, "t2", "m2"));
    assert.equal(names.some((n) => n.startsWith(".tmp-")), false);
  });

  it("writeDelivery 对非法 payload 抛错且不产生文件", () => {
    const dir = mailboxDir(root, "t3", "m3");
    const bad: unknown[] = [
      { ...payload(), body: undefined },
      { ...payload(), kind: "x" },
      { ...payload(), extra: 1 },
    ];
    for (const item of bad) {
      assert.throws(() => writeDelivery(root, "t3", "m3", item as MailboxFile));
    }
    assert.equal(existsSync(dir), false);
  });

  it("readDelivery 正常读回", () => {
    const fileRel = writeDelivery(root, "t4", "m4", payload({ seq: 7, delivery_id: "d7" }));
    const result = readDelivery(root, "t4", "m4", fileRel);
    assert.equal(result.ok, true);
    if (result.ok) assert.deepEqual(result.payload, payload({ seq: 7, delivery_id: "d7" }));
  });

  it("readDelivery 失败分支：不存在 / 坏 JSON / 校验不过 / 非法文件名", () => {
    const dir = mailboxDir(root, "t5", "m5");
    mkdirSync(dir, { recursive: true });
    const missing = readDelivery(root, "t5", "m5", "00000001-nope.json");
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.ok(missing.error.includes("不存在"));

    writeFileSync(join(dir, "00000002-bad.json"), "{not json", "utf8");
    const badJson = readDelivery(root, "t5", "m5", "00000002-bad.json");
    assert.equal(badJson.ok, false);
    if (!badJson.ok) assert.ok(badJson.error.includes("JSON"));

    writeFileSync(
      join(dir, "00000003-schema.json"),
      JSON.stringify({ delivery_id: "d3", seq: 3, kind: "dm" }),
      "utf8",
    );
    const badSchema = readDelivery(root, "t5", "m5", "00000003-schema.json");
    assert.equal(badSchema.ok, false);
    if (!badSchema.ok) assert.ok(badSchema.error.includes("校验"));

    for (const fileRel of ["../x.json", "sub/x.json", ".."]) {
      const illegal = readDelivery(root, "t5", "m5", fileRel);
      assert.equal(illegal.ok, false);
      if (!illegal.ok) assert.ok(illegal.error.includes("非法文件名"), fileRel);
    }
  });
});

describe("mailbox 隔离与修复", () => {
  it("quarantineDelivery 移动文件；不存在/非法 fileRel 返回 false 不抛错", () => {
    const fileRel = writeDelivery(root, "t6", "m6", payload({ seq: 2, delivery_id: "d2" }));
    const dir = mailboxDir(root, "t6", "m6");
    assert.equal(quarantineDelivery(root, "t6", "m6", fileRel), true);
    assert.equal(existsSync(join(dir, fileRel)), false);
    assert.equal(existsSync(join(quarantineDir(root, "t6", "m6"), fileRel)), true);
    // 固定行为：文件不存在与非法 fileRel 都返回 false（不抛错）。
    assert.equal(quarantineDelivery(root, "t6", "m6", fileRel), false);
    assert.equal(quarantineDelivery(root, "t6", "m6", "../x.json"), false);
    assert.equal(quarantineDelivery(root, "t6", "m6", "sub/x.json"), false);
  });

  it("listQuarantined：目录不存在返回 []，有文件返回字典序", () => {
    assert.deepEqual(listQuarantined(root, "t7", "nobody"), []);
    const qdir = quarantineDir(root, "t7", "m7");
    mkdirSync(qdir, { recursive: true });
    for (const name of ["00000003-c.json", "00000001-a.json", "00000002-b.json"]) {
      writeFileSync(join(qdir, name), "{}", "utf8");
    }
    assert.deepEqual(listQuarantined(root, "t7", "m7"), [
      "00000001-a.json",
      "00000002-b.json",
      "00000003-c.json",
    ]);
  });

  it("repairMailbox：合法移回收件箱、非法留在隔离区；隔离目录不存在返回空", () => {
    assert.deepEqual(repairMailbox(root, "t8", "nobody"), { repaired: [], remaining: [] });
    const dir = mailboxDir(root, "t8", "m8");
    const qdir = quarantineDir(root, "t8", "m8");
    mkdirSync(qdir, { recursive: true });
    const good = payload({ seq: 5, delivery_id: "d5" });
    writeFileSync(join(qdir, "00000005-d5.json"), JSON.stringify(good), "utf8");
    writeFileSync(join(qdir, "00000006-d6.json"), "{broken", "utf8");
    writeFileSync(join(qdir, "00000007-d7.json"), JSON.stringify({ seq: 7 }), "utf8");

    const result = repairMailbox(root, "t8", "m8");
    assert.deepEqual(result.repaired, ["00000005-d5.json"]);
    assert.deepEqual(result.remaining, ["00000006-d6.json", "00000007-d7.json"]);
    assert.equal(existsSync(join(dir, "00000005-d5.json")), true);
    assert.equal(existsSync(join(qdir, "00000005-d5.json")), false);
    const back = readDelivery(root, "t8", "m8", "00000005-d5.json");
    assert.equal(back.ok, true);
    if (back.ok) assert.deepEqual(back.payload, good);
    assert.deepEqual(listQuarantined(root, "t8", "m8"), [
      "00000006-d6.json",
      "00000007-d7.json",
    ]);
  });
});
