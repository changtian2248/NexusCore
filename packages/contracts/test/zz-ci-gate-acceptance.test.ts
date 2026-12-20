import assert from "node:assert/strict";
import { it } from "node:test";

// 故意红的验收测试（docs/CI.md 分支保护第 4 步）：开 PR 确认两个
// 门禁 check 红且合并被挡，验收完关 PR 删分支。这条永远不许进 main。
it("CI 门禁验收：这条故意失败", () => {
  assert.equal(1, 2, "故意红，验收分支保护用");
});
