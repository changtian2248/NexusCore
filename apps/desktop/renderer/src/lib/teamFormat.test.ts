import { describe, expect, it } from "vitest";
import {
  TEAM_ATTEMPT_STATUSES,
  TEAM_DELIVERY_STATUSES,
  TEAM_MEMBER_STATUSES,
  TEAM_STATUSES,
  TEAM_TASK_STATUSES,
} from "@nexuscore/contracts";
import {
  attemptStatusLabel,
  deliveryStatusLabel,
  excerpt,
  memberRoleLabel,
  memberStatusLabel,
  shortId,
  taskStatusLabel,
  teamStatusLabel,
  teamStatusTone,
} from "./teamFormat.js";

/** 断言返回的是非空、含中文的文案。 */
function expectChineseLabel(value: string): void {
  expect(value.length).toBeGreaterThan(0);
  expect(/[\u4e00-\u9fa5]/.test(value)).toBe(true);
}

describe("teamFormat 状态文案", () => {
  it("五个状态 label 覆盖枚举全部取值且返回非空中文", () => {
    for (const status of TEAM_STATUSES) expectChineseLabel(teamStatusLabel(status));
    for (const status of TEAM_MEMBER_STATUSES) expectChineseLabel(memberStatusLabel(status));
    for (const status of TEAM_TASK_STATUSES) expectChineseLabel(taskStatusLabel(status));
    for (const status of TEAM_ATTEMPT_STATUSES) expectChineseLabel(attemptStatusLabel(status));
    for (const status of TEAM_DELIVERY_STATUSES) expectChineseLabel(deliveryStatusLabel(status));
  });

  it("teamStatusTone：active→ok，paused→warn，其它→muted", () => {
    expect(teamStatusTone("active")).toBe("ok");
    expect(teamStatusTone("paused")).toBe("warn");
    expect(teamStatusTone("completed")).toBe("muted");
    expect(teamStatusTone("archived")).toBe("muted");
  });

  it("memberRoleLabel：负责人 / 成员", () => {
    expect(memberRoleLabel("lead")).toBe("负责人");
    expect(memberRoleLabel("member")).toBe("成员");
  });

  it("shortId：长 id 取前 8 位，空串返回「—」", () => {
    expect(shortId("0123456789abcdef")).toBe("01234567");
    expect(shortId("abc")).toBe("abc");
    expect(shortId("0123456789abcdef", 4)).toBe("0123");
    expect(shortId("")).toBe("—");
  });

  it("excerpt：去首尾空白、截断加 …、空值返回空串", () => {
    expect(excerpt("  你好世界  ")).toBe("你好世界");
    expect(excerpt("一二三四五", 3)).toBe("一二…");
    expect(excerpt("")).toBe("");
    expect(excerpt("   ")).toBe("");
    expect(excerpt(null)).toBe("");
    expect(excerpt(undefined)).toBe("");
  });
});
