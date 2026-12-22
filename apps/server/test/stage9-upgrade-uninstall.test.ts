/**
 * 9.8：升级迁移脚本安全性（v19 → v22 不丢数据、可回滚）与 Linux .deb 卸载脚本干净度校验。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { Store } from "../src/db.js";
import { listDatabaseSnapshots, restoreDatabaseSnapshot } from "../src/db-guard.js";

describe("9.8 升级迁移安全与卸载干净度", () => {
  it("从 v19 老库升级到最新版本（v22）：旧数据零丢失、生成快照、可无损回滚到 v19", () => {
    const dir = mkdtempSync(join(tmpdir(), "nxc-s98-mig-"));
    try {
      // 先创建当前版本库拿到完整表结构，再退回到模拟的 v19 形状（去掉 v20/v21/v22 新增表/索引/版本号）
      const seed = new Store(dir);
      const ts = new Date().toISOString();
      seed.db
        .prepare("INSERT INTO sessions (id, title, harness, status, adapter_protocol_version, created_at, updated_at) VALUES ('s-v19', 'old-session', 'mock', 'idle', 1, ?, ?)")
        .run(ts, ts);
      seed.db
        .prepare("INSERT INTO teams (id, name, parent_session_id, status, max_messages, created_at, updated_at) VALUES ('t-v19', 'old-team', 's-v19', 'active', 100, ?, ?)")
        .run(ts, ts);
      seed.db
        .prepare("INSERT INTO team_messages (id, team_id, from_member_id, kind, body, auto_reply, created_at) VALUES ('m-v19', 't-v19', 'lead', 'broadcast', 'legacy message', 0, ?)")
        .run(ts);
      seed.db
        .prepare("INSERT INTO app_kv (key, value, updated_at) VALUES ('keep.key', '\"precious\"', ?)")
        .run(ts);
      seed.db.close();

      // 用纯 SQLite 回退至 v19（删除 v20-v22 迁移记录与新建对象）
      const raw = new DatabaseSync(join(dir, "nexuscore.db"));
      raw.exec(`
        DROP TABLE IF EXISTS quota_cooldown_holds;
        DROP TABLE IF EXISTS quota_cooldowns;
        DROP TABLE IF EXISTS quota_center_windows;
        DROP TABLE IF EXISTS dispatch_routing_rules;
        DELETE FROM schema_migrations WHERE version >= 20;
      `);
      raw.close();

      // 注：team_messages 上 v20 的列在 SQLite 旧版不可轻易 DROP（忽略已有列仅测新增表回滚？
      // 为了真跑 v19 → v22 的 ALTER TABLE 迁移，用建表复制移除 v20 四列！）
      const raw2 = new DatabaseSync(join(dir, "nexuscore.db"));
      raw2.exec(`
        PRAGMA foreign_keys = OFF;
        CREATE TABLE team_messages_v19 (
          id TEXT PRIMARY KEY,
          client_message_id TEXT,
          team_id TEXT NOT NULL REFERENCES teams(id),
          from_member_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          to_member_id TEXT,
          body TEXT NOT NULL,
          auto_reply INTEGER NOT NULL DEFAULT 0,
          sender_kind TEXT NOT NULL DEFAULT 'member',
          in_reply_to_message_id TEXT,
          created_at TEXT NOT NULL,
          UNIQUE (team_id, client_message_id)
        );
        INSERT INTO team_messages_v19 (id, client_message_id, team_id, from_member_id, kind, to_member_id, body, auto_reply, sender_kind, in_reply_to_message_id, created_at)
        SELECT id, client_message_id, team_id, from_member_id, kind, to_member_id, body, auto_reply, sender_kind, in_reply_to_message_id, created_at FROM team_messages;
        DROP TABLE team_messages;
        ALTER TABLE team_messages_v19 RENAME TO team_messages;
        CREATE INDEX team_messages_team_idx ON team_messages(team_id, created_at);
        PRAGMA foreign_keys = ON;
      `);
      raw2.close();

      // 正式用 Store 打开：自动拍 v19 迁移前快照并升到 v20, v21, v22
      const upgraded = new Store(dir);
      assert.deepEqual(upgraded.migrated, [20, 21, 22, 23]);
      assert.equal(upgraded.preMigrationSnapshot?.schema_version, 19);
      assert.equal(upgraded.getSession("s-v19")?.title, "old-session");
      assert.equal(upgraded.getTeam("t-v19")?.name, "old-team");
      assert.equal(upgraded.getTeamMessage("m-v19")?.body, "legacy message");
      assert.equal(upgraded.getKv("keep.key"), '"precious"');
      assert.equal(
        (upgraded.db.prepare("PRAGMA integrity_check").get() as Record<string, string>)["integrity_check"],
        "ok",
      );
      upgraded.db.close();

      // 回滚到 v19 迁移前快照，验证原库改名保留且旧数据完整
      const snaps = listDatabaseSnapshots(join(dir, "nexuscore.db"));
      const v19Snap = snaps.find((s) => s.schema_version === 19);
      assert.ok(v19Snap, "必须存在 v19 迁移前快照");
      const rolled = restoreDatabaseSnapshot(join(dir, "nexuscore.db"), v19Snap.name);
      assert.ok(rolled.replaced && existsSync(rolled.replaced), "升级后的库应改名保留不删除");

      const check = new DatabaseSync(join(dir, "nexuscore.db"), { readOnly: true });
      const maxVer = (check.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number }).v;
      assert.equal(maxVer, 19);
      assert.equal((check.prepare("SELECT body FROM team_messages WHERE id = 'm-v19'").get() as { body: string }).body, "legacy message");
      check.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Linux .deb maintainer 脚本与卸载干净度检查：语法合法、卸载默认保留 ~/.nexuscore、无强杀指令", {
    skip: process.platform !== "linux" ? "Linux maintainer 脚本检查" : false,
  }, () => {
    const repoRoot = join(import.meta.dirname, "../../../..");
    const scripts = ["postinst", "prerm", "postrm"];
    for (const s of scripts) {
      const p = join(repoRoot, "packaging/linux/debian", s);
      assert.ok(existsSync(p), `缺少 ${p}`);
      const syn = spawnSync("sh", ["-n", p], { encoding: "utf8" });
      assert.equal(syn.status, 0, `${s} 语法检查失败：${syn.stderr}`);
      const text = readFileSync(p, "utf8");
      assert.ok(!/\bkill\s+-9\b|\bpkill\s+-9\b/.test(text), `${s} 不允许强杀用户进程`);
      assert.ok(!/rm\s+-rf\s+.*\.nexuscore/.test(text), `${s} 卸载/purge 不允许静默删除 ~/.nexuscore 用户数据`);
    }

    // 模拟隔离 HOME 执行 postrm remove 与 purge：~/.nexuscore 数据必须原样保留
    const fakeHome = mkdtempSync(join(tmpdir(), "nxc-s98-home-"));
    try {
      const dataDir = join(fakeHome, ".nexuscore");
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(join(dataDir, "keep.txt"), "do-not-delete", "utf8");
      for (const action of ["remove", "purge"]) {
        const res = spawnSync("sh", [join(repoRoot, "packaging/linux/debian/postrm"), action], {
          encoding: "utf8",
          env: { ...process.env, HOME: fakeHome },
        });
        assert.equal(res.status, 0, `postrm ${action} 失败：${res.stderr}`);
        assert.equal(readFileSync(join(dataDir, "keep.txt"), "utf8"), "do-not-delete");
      }
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});
