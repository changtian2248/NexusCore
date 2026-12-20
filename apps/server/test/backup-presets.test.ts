import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ERROR_CODES } from "@nexuscore/contracts";
import { Store } from "../src/db.js";
import {
  BUILTIN_PRESETS,
  deleteUserPreset,
  effectiveCategories,
  listUserPresets,
  resolvePreset,
  saveUserPreset,
} from "../src/backup/presets.js";
import { HttpError } from "../src/errors.js";

const dir = mkdtempSync(join(tmpdir(), "nexuscore-presets-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function store(): Store {
  return new Store(join(dir, `db-${Math.random().toString(16).slice(2)}`));
}

describe("内置预设", () => {
  it("三个内置预设的标签、类别和密钥标记正确", () => {
    for (const id of ["settings", "standard", "full"] as const) {
      const resolved = resolvePreset({ preset: id }, []);
      assert.equal(resolved.label, BUILTIN_PRESETS[id].label["zh-CN"]);
      assert.deepEqual(resolved.categories, BUILTIN_PRESETS[id].categories);
      assert.equal(resolved.contains_secrets, id === "full");
      assert.equal(resolved.requires_password, id === "full");
      assert.equal(resolved.user_preset_id, null);
    }
  });

  it("custom 缺类别或空数组返回 400", () => {
    for (const input of [{ preset: "custom" as const }, { preset: "custom" as const, custom_categories: [] }]) {
      assert.throws(() => resolvePreset(input, []), (error: unknown) => {
        assert.ok(error instanceof HttpError);
        assert.equal(error.code, ERROR_CODES.VALIDATION_INVALID_REQUEST);
        assert.equal(error.status, 400);
        return true;
      });
    }
  });

  it("user_preset_id 命中取用户类别，未命中 400", () => {
    const presets = [
      { id: "p1", name: "我的", categories: ["skills" as const], created_at: "t" },
    ];
    const hit = resolvePreset({ preset: "settings", user_preset_id: "p1" }, presets);
    assert.equal(hit.preset_id, "custom");
    assert.deepEqual(hit.categories, ["skills"]);
    assert.equal(hit.user_preset_id, "p1");
    assert.equal(hit.contains_secrets, false);
    assert.throws(
      () => resolvePreset({ preset: "settings", user_preset_id: "missing" }, presets),
      (error: unknown) => error instanceof HttpError && error.status === 400,
    );
  });
});

describe("effectiveCategories", () => {
  it("dsh 内置预设追加 plugins，custom 和非 dsh 不追加", () => {
    const settings = resolvePreset({ preset: "settings" }, []);
    assert.ok(effectiveCategories(settings, "dsh", { includeAppSettings: false }).includes("plugins"));
    assert.ok(!effectiveCategories(settings, "codex", { includeAppSettings: false }).includes("plugins"));
    const custom = resolvePreset({ preset: "custom", custom_categories: ["settings"] }, []);
    assert.ok(!effectiveCategories(custom, "dsh", { includeAppSettings: false }).includes("plugins"));
    const full = resolvePreset({ preset: "full" }, []);
    const once = effectiveCategories(full, "dsh", { includeAppSettings: false });
    assert.equal(once.filter((category) => category === "plugins").length, 1);
  });
});

describe("用户预设", () => {
  it("保存、覆盖、列表、删除，存在 app_kv", () => {
    const db = store();
    const first = saveUserPreset(db, { name: "  日常  ", categories: ["settings", "settings"] }, () => "t1");
    assert.equal(first.name, "日常");
    assert.deepEqual(first.categories, ["settings"]);
    assert.equal(first.created_at, "t1");
    const again = saveUserPreset(
      db,
      { id: first.id, name: "改名", categories: ["skills", "memory"] },
      () => "t2",
    );
    assert.equal(again.id, first.id);
    assert.equal(again.created_at, "t1");
    assert.equal(listUserPresets(db).length, 1);
    const raw = db.getKv("backup.user_presets");
    assert.ok(raw !== undefined && raw.includes(first.id));
    assert.equal(deleteUserPreset(db, first.id), true);
    assert.equal(deleteUserPreset(db, first.id), false);
    assert.deepEqual(listUserPresets(db), []);
    db.close();
  });

  it("名称空白、超长、空类别、非法类别、超过 20 个都是 400", () => {
    const db = store();
    for (const input of [
      { name: "   ", categories: ["settings" as const] },
      { name: "x".repeat(41), categories: ["settings" as const] },
      { name: "空", categories: [] },
      { name: "坏", categories: ["nope" as never] },
    ]) {
      assert.throws(() => saveUserPreset(db, input), (error: unknown) => error instanceof HttpError && error.status === 400);
    }
    for (let i = 0; i < 20; i++) saveUserPreset(db, { name: `p${i}`, categories: ["settings"] }, () => "t");
    assert.throws(
      () => saveUserPreset(db, { name: "超额", categories: ["settings"] }),
      (error: unknown) => error instanceof HttpError && error.status === 400,
    );
    db.close();
  });

  it("损坏的 JSON 当成空列表", () => {
    const db = store();
    db.setKv("backup.user_presets", "{这不是json", "t");
    assert.deepEqual(listUserPresets(db), []);
    db.close();
  });
});
