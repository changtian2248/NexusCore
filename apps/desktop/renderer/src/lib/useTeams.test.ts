import { describe, expect, it } from "vitest";
import type { Team } from "@nexuscore/contracts";
import { mergeTeamList } from "./teamState.js";

/**
 * 团队列表刷新竞态（M3-FE-04）：refresh 响应可能是旧快照，
 * 请求期间到达的实时事件必须覆盖响应中的同名团队。
 */

function makeTeam(id: string, status: string, createdAt: string): Team {
  return { id, status, created_at: createdAt } as unknown as Team;
}

describe("mergeTeamList：响应 + 期间事件覆盖", () => {
  it("overrides 中的事件值覆盖响应旧状态；未被覆盖的以响应为准", () => {
    const list = [
      makeTeam("t-1", "active", "2026-12-17T00:00:00.000Z"),
      makeTeam("t-2", "active", "2026-12-16T00:00:00.000Z"),
    ];
    const overrides = new Map<string, Team>([
      ["t-1", makeTeam("t-1", "paused", "2026-12-17T00:00:00.000Z")],
    ]);

    const merged = mergeTeamList(list, overrides);
    // t-1 被事件改为 paused → active 的 t-2 排前
    expect(merged.map((team) => team.id)).toEqual(["t-2", "t-1"]);
    expect(merged.find((team) => team.id === "t-1")?.status).toBe("paused");
    expect(merged.find((team) => team.id === "t-2")?.status).toBe("active");
  });

  it("响应中不存在但期间新建的团队会被追加（刚创建的团队不消失）", () => {
    const list = [makeTeam("t-1", "active", "2026-12-17T00:00:00.000Z")];
    const created = makeTeam("t-2", "active", "2026-12-18T00:00:00.000Z");
    const overrides = new Map<string, Team>([["t-2", created]]);

    const merged = mergeTeamList(list, overrides);
    expect(merged.map((team) => team.id)).toEqual(["t-2", "t-1"]);
  });

  it("无 overrides 时等价于响应列表排序；合并结果按列表顺序稳定排序", () => {
    const list = [
      makeTeam("t-1", "archived", "2026-12-18T00:00:00.000Z"),
      makeTeam("t-2", "active", "2026-12-17T00:00:00.000Z"),
    ];
    expect(mergeTeamList(list, new Map()).map((team) => team.id)).toEqual(["t-2", "t-1"]);

    const overrides = new Map<string, Team>([
      ["t-1", makeTeam("t-1", "active", "2026-12-18T00:00:00.000Z")],
    ]);
    // 状态变化后 t-1 应排到 active 组且 created_at 更新的在前
    expect(mergeTeamList(list, overrides).map((team) => team.id)).toEqual(["t-1", "t-2"]);
  });

  it("不修改入参（不可变）", () => {
    const list = [makeTeam("t-1", "active", "2026-12-17T00:00:00.000Z")];
    const overrides = new Map<string, Team>([
      ["t-1", makeTeam("t-1", "archived", "2026-12-17T00:00:00.000Z")],
    ]);
    mergeTeamList(list, overrides);
    expect(list[0]?.status).toBe("active");
  });
});
