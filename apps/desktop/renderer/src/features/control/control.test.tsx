import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { duration, originLabel } from "./Quota.js";
import { Hit } from "./Rules.js";
import { Mobile } from "./Mobile.js";
import { ct } from "./strings.js";

describe("额度与分工视图", () => {
  it("只标注后端报告的来源", () => {
    expect(["manual", "official", "estimated", "unknown", "other"].map(originLabel)).toEqual([
      ct.manual,
      ct.official,
      ct.estimated,
      ct.unknownSource,
      ct.unknownSource,
    ]);
  });
  it("冷却跨天不回绕，倒计时结束不宣称已经续跑", () => {
    expect(duration(90061)).toBe("25:01:01");
    expect(duration(null)).toBe(ct.timeUnknown);
    expect(duration(-1)).toBe(ct.awaitingConfirmation);
  });
  it("区分缺少命中字段、未命中与命中", () => {
    expect(renderToStaticMarkup(<Hit decision={{}} />)).toBe("");
    expect(renderToStaticMarkup(<Hit decision={{ matched_rule: null }} />)).toContain(ct.noMatchingRule);
    expect(
      renderToStaticMarkup(
        <Hit
          decision={{
            matched_rule: { rule_name: "review", matched_paths: ["src/a"], target_model: "model-A" },
          }}
        />,
      ),
    ).toContain("model-A");
  });
  it("手机状态页不提供审批和录入入口", () => {
    const html = renderToStaticMarkup(<Mobile sessions={[]} ready={false} />);
    expect(html).toContain(ct.awaitingApproval);
    expect(html).toContain(ct.offline);
    expect(html).not.toMatch(/<button|<form|<input/);
  });
});
