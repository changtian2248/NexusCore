// CT3-BE-05：旧记忆只读扫描 + 逐项确认导入测试（docs/CT3_SPEC.md §6）。
// 只用临时目录与真实 MemoryService（临时 dataDir）；扫描绝不改源文件。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { after, describe, it } from "node:test";
import {
  ERROR_CODES,
  legacyScanResultSchema,
  legacyImportResultSchema,
} from "@nexuscore/contracts";
import { HttpError } from "../src/errors.js";
import { importLegacy, scanLegacy } from "../src/memory/legacy.js";
import { MemoryService } from "../src/memory/service.js";

const USER_SCOPE = "scope_user_default";
const roots: string[] = [];
const services: MemoryService[] = [];

after(() => {
  for (const service of services) {
    try {
      service.close();
    } catch {
      // 已关闭，忽略。
    }
  }
  services.length = 0;
  for (const dir of roots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 个别临时目录仍被占用时不让清理拖垮整组。
    }
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function newMemory(dataDir: string): MemoryService {
  const memory = new MemoryService({ dataDir, now: () => "2026-01-07T12:00:00.000Z" });
  services.push(memory);
  return memory;
}

const PARAGRAPH_A =
  "NexusCore 的记忆写路径只经过 MemoryService，任何模块都不得直接写 SQLite，这是本轮确定的架构约束。";
const PARAGRAPH_B =
  "所有长期记忆条目都必须带来源引用，导入的条目要能在视图文件里被人工核对一遍。";
const PARAGRAPH_C =
  "旧记忆文件保留原样加载，扫描只产出候选清单，不修改也不删除用户的任何源文件。";

/** 捕获 HttpError 并断言错误码与状态。 */
function expectHttpError(fn: () => unknown, code: string, status: number): void {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof HttpError, `应抛 HttpError，实际 ${String(error)}`);
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    return;
  }
  assert.fail("应当抛错但没有抛");
}

describe("CT3-BE-05 旧记忆只读扫描 / 确认导入", () => {
  it("1. 只读扫描：产出候选，且不改源文件、不自动写库", () => {
    const dataDir = tempDir("nexuscore-ct3-legacy-data-");
    const legacyDir = tempDir("nexuscore-ct3-legacy-src-");
    const memory = newMemory(dataDir);

    const aPath = join(legacyDir, "a.md");
    const bPath = join(legacyDir, "b.txt");
    writeFileSync(
      aPath,
      `# 项目决策\n\n${PARAGRAPH_A}\n\n${PARAGRAPH_B}\n\n${PARAGRAPH_C}\n`,
      "utf8",
    );
    writeFileSync(bPath, `${PARAGRAPH_C}\n`, "utf8");

    const before = [aPath, bPath].map((file) => ({
      bytes: readFileSync(file),
      mtimeMs: statSync(file).mtimeMs,
    }));

    const result = legacyScanResultSchema.parse(scanLegacy([legacyDir]));
    assert.ok(result.scanned_files >= 2);
    assert.ok(result.candidates.length > 0);
    for (const candidate of result.candidates) {
      assert.ok(candidate.candidate_id.startsWith("legacy:"));
      assert.ok(candidate.excerpt.length > 0);
      assert.ok(["user", "feedback", "project", "reference"].includes(candidate.suggested_type));
      assert.ok(["user", "project", "team", "agent", "mission"].includes(candidate.suggested_scope_kind));
      assert.ok(candidate.confidence >= 0.4 && candidate.confidence <= 0.8);
    }

    // 源文件内容与 mtime 未变。
    [aPath, bPath].forEach((file, index) => {
      assert.deepEqual(readFileSync(file), before[index]!.bytes);
      assert.equal(statSync(file).mtimeMs, before[index]!.mtimeMs);
    });
    // 不自动写入记忆库。
    assert.equal(memory.store.listMemoryEntries(USER_SCOPE).length, 0);
  });

  it("2. 启发式：suggested_type / suggested_scope_kind / confidence", () => {
    const legacyDir = tempDir("nexuscore-ct3-legacy-heur-");
    const missionDir = join(legacyDir, "mission-notes");
    mkdirSync(missionDir, { recursive: true });

    const pad = "这是一段足够长的补充说明文字，用来保证块长度超过三十个字符的阈值要求。";
    writeFileSync(join(legacyDir, "pref.md"), `## 记录\n\n我喜欢的编辑器是 Neovim，偏好深色主题。${pad}\n`, "utf8");
    writeFileSync(join(legacyDir, "lesson.md"), `## 记录\n\n上次的教训是踩坑后没有写测试，错误反复出现。${pad}\n`, "utf8");
    writeFileSync(join(legacyDir, "plan.md"), `## 记录\n\n本项目的架构决策与里程碑计划已经确定。${pad}\n`, "utf8");
    writeFileSync(
      join(legacyDir, "ref.md"),
      `## 记录\n\n参考文档见 http://example.com/spec ，请先阅读该链接。${pad}\n`,
      "utf8",
    );
    writeFileSync(join(legacyDir, "USER_PROFILE.md"), `## 记录\n\n${pad}\n`, "utf8");
    writeFileSync(join(missionDir, "note.md"), `## 记录\n\n这条记录只存在于 mission 目录，用来验证范围启发式。${pad}\n`, "utf8");

    const result = legacyScanResultSchema.parse(scanLegacy([legacyDir]));

    const findByFile = (name: string) =>
      result.candidates.find((candidate) => basename(candidate.source_path).toLowerCase() === name);
    const findByDir = (name: string) =>
      result.candidates.find((candidate) => candidate.source_path.toLowerCase().includes(name));

    assert.equal(findByFile("pref.md")?.suggested_type, "user");
    assert.equal(findByFile("lesson.md")?.suggested_type, "feedback");
    assert.equal(findByFile("plan.md")?.suggested_type, "project");
    assert.equal(findByFile("ref.md")?.suggested_type, "reference");

    assert.equal(findByFile("user_profile.md")?.suggested_scope_kind, "user");
    assert.equal(findByDir("mission-notes")?.suggested_scope_kind, "mission");

    for (const candidate of result.candidates) {
      assert.ok(candidate.confidence >= 0.4 && candidate.confidence <= 0.8);
    }
  });

  it("3. skipped 与上限：not_found / too_large / unsupported / 隐藏与依赖目录 / truncated_at_1", () => {
    const legacyDir = tempDir("nexuscore-ct3-legacy-skip-");
    writeFileSync(join(legacyDir, "one.md"), `${PARAGRAPH_A}\n`, "utf8");
    writeFileSync(join(legacyDir, "two.md"), `${PARAGRAPH_B}\n`, "utf8");
    writeFileSync(join(legacyDir, "pic.png"), "not-a-real-png", "utf8");
    mkdirSync(join(legacyDir, ".git"), { recursive: true });
    writeFileSync(join(legacyDir, ".git", "x.md"), `${PARAGRAPH_A}\n`, "utf8");
    mkdirSync(join(legacyDir, "node_modules"), { recursive: true });
    writeFileSync(join(legacyDir, "node_modules", "y.md"), `${PARAGRAPH_A}\n`, "utf8");
    mkdirSync(join(legacyDir, ".hidden"), { recursive: true });
    writeFileSync(join(legacyDir, ".hidden", "z.md"), `${PARAGRAPH_A}\n`, "utf8");

    // 不存在的路径。
    const missing = scanLegacy([join(legacyDir, "nope.md")]);
    assert.ok(missing.skipped.some((entry) => entry.endsWith(": not_found")));

    // 过大文件。
    const big = join(legacyDir, "big.md");
    writeFileSync(big, `${PARAGRAPH_A}\n${PARAGRAPH_B}\n${PARAGRAPH_C}\n`, "utf8");
    const tooLarge = scanLegacy([big], { maxFileBytes: 50 });
    assert.ok(tooLarge.skipped.some((entry) => entry.endsWith(": too_large")));
    assert.equal(tooLarge.candidates.length, 0);

    // 不支持的扩展名。
    const unsupported = scanLegacy([join(legacyDir, "pic.png")]);
    assert.ok(unsupported.skipped.some((entry) => entry.endsWith(": unsupported")));

    // 目录扫描：隐藏目录、.git、node_modules 不被读；maxFiles=1 触发截断。
    const truncated = scanLegacy([legacyDir], { maxFiles: 1 });
    assert.equal(truncated.scanned_files, 1);
    assert.ok(truncated.skipped.some((entry) => entry.endsWith(`: truncated_at_1`)));
    const all = scanLegacy([legacyDir]);
    const paths = all.candidates.map((candidate) => candidate.source_path);
    assert.ok(paths.every((path) => !path.includes(".git") && !path.includes("node_modules") && !path.includes(".hidden")));
  });

  it("4. 去重与稳定 candidate_id", () => {
    const legacyDir = tempDir("nexuscore-ct3-legacy-dedupe-");
    const first = join(legacyDir, "first.md");
    const second = join(legacyDir, "second.md");
    writeFileSync(first, `${PARAGRAPH_A}\n`, "utf8");
    writeFileSync(second, `${PARAGRAPH_A}\n`, "utf8");

    const result = scanLegacy([legacyDir]);
    assert.equal(result.candidates.length, 1);
    assert.ok(result.candidates[0]!.candidate_id.startsWith("legacy:"));

    const again = scanLegacy([first]);
    assert.equal(again.candidates[0]!.candidate_id, result.candidates[0]!.candidate_id);
  });

  it("5. 确认导入：幂等 + revision/change_reason + 视图刷新", () => {
    const dataDir = tempDir("nexuscore-ct3-legacy-import-");
    const memory = newMemory(dataDir);
    const sourceA = join(dataDir, "legacy-a.md");
    const sourceB = join(dataDir, "legacy-b.md");

    const body = {
      scope_id: USER_SCOPE,
      items: [
        {
          candidate_id: "legacy:aaa",
          source_path: sourceA,
          type: "project" as const,
          title: "导入条目甲",
          summary: "甲的摘要",
          body_md: PARAGRAPH_A,
          tags: ["legacy"],
        },
        {
          candidate_id: "legacy:bbb",
          source_path: sourceB,
          type: "user" as const,
          title: "导入条目乙",
          summary: "",
          body_md: PARAGRAPH_B,
          tags: [],
        },
      ],
    };

    const first = legacyImportResultSchema.parse(importLegacy(memory, USER_SCOPE, body));
    assert.equal(first.created, 2);
    assert.equal(first.updated, 0);
    assert.equal(first.entries.length, 2);
    for (const entry of first.entries) {
      assert.equal(entry.revision, 1);
      assert.ok(entry.source_refs.some((ref) => ref === sourceA || ref === sourceB));
      const revisions = memory.store.listMemoryRevisions(entry.id);
      assert.equal(revisions.length, 1);
      assert.equal(revisions[0]!.change_reason, "legacy import");
    }

    const second = legacyImportResultSchema.parse(importLegacy(memory, USER_SCOPE, body));
    assert.equal(second.created, 0);
    assert.equal(second.updated, 2);
    assert.deepEqual(
      second.entries.map((entry) => entry.id),
      first.entries.map((entry) => entry.id),
    );
    assert.equal(memory.store.listMemoryEntries(USER_SCOPE).length, 2);

    const viewPath = join(dataDir, "memory", "views", USER_SCOPE, "MEMORY.md");
    assert.ok(existsSync(viewPath));
    const view = readFileSync(viewPath, "utf8");
    assert.ok(view.includes("导入条目甲"));
    assert.ok(view.includes("导入条目乙"));
  });

  it("6. 整批预检失败不写入任何项：敏感 400 / 墓碑 409 / 作用域 404", () => {
    const dataDir = tempDir("nexuscore-ct3-legacy-precheck-");
    const memory = newMemory(dataDir);

    const sensitiveBody = {
      scope_id: USER_SCOPE,
      items: [
        {
          source_path: join(dataDir, "ok.md"),
          type: "project" as const,
          title: "正常项",
          summary: "",
          body_md: PARAGRAPH_A,
          tags: [],
        },
        {
          source_path: join(dataDir, "bad.md"),
          type: "project" as const,
          title: "含密钥项",
          summary: "",
          body_md: `密钥 sk-abcdefgh1234 不要写入 ${PARAGRAPH_B}`,
          tags: [],
        },
      ],
    };
    expectHttpError(
      () => importLegacy(memory, USER_SCOPE, sensitiveBody),
      ERROR_CODES.MEMORY_SENSITIVE_CONTENT,
      400,
    );
    assert.equal(memory.store.listMemoryEntries(USER_SCOPE).length, 0);

    // 墓碑防复活：先创建再 delete 遗忘，同幂等键导入 → 409 且整批不写。
    const upserted = memory.upsertEntry(
      { kind: "owner" },
      {
        scope_id: USER_SCOPE,
        type: "project",
        title: "将被遗忘",
        summary: "",
        body_md: PARAGRAPH_C,
        tags: [],
        source_refs: [],
        idempotency_key: "legacy-tombstone-key",
      },
    );
    memory.forget({ kind: "owner" }, USER_SCOPE, upserted.entry.id, { reason: "清理", mode: "delete" });
    assert.equal(memory.store.listMemoryEntries(USER_SCOPE).length, 0);

    const tombstoneBody = {
      scope_id: USER_SCOPE,
      items: [
        {
          source_path: join(dataDir, "ok2.md"),
          type: "project" as const,
          title: "本该写入的第一项",
          summary: "",
          body_md: PARAGRAPH_A,
          tags: [],
        },
        {
          source_path: join(dataDir, "tomb.md"),
          type: "project" as const,
          title: "复活项",
          summary: "",
          body_md: PARAGRAPH_B,
          tags: [],
          idempotency_key: "legacy-tombstone-key",
        },
      ],
    };
    expectHttpError(
      () => importLegacy(memory, USER_SCOPE, tombstoneBody),
      ERROR_CODES.MEMORY_CONFLICT,
      409,
    );
    assert.equal(memory.store.listMemoryEntries(USER_SCOPE).length, 0);

    // 不存在的作用域 → 404。
    expectHttpError(
      () =>
        importLegacy(memory, "scope_nope", {
          scope_id: "scope_nope",
          items: [
            {
              source_path: join(dataDir, "ok3.md"),
              type: "project" as const,
              title: "任意项",
              summary: "",
              body_md: PARAGRAPH_A,
              tags: [],
            },
          ],
        }),
      ERROR_CODES.MEMORY_SCOPE_NOT_FOUND,
      404,
    );
  });
});
