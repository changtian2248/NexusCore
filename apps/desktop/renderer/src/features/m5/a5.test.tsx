import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ModelCatalogView } from "@nexuscore/contracts";
import { credentialLabel, dirtyFields, isDangerousPermission, modelVerification, permissionNote, searchSettings } from "./a5Logic.js";
import { CredentialField, ModelPicker, UnsavedBar } from "./a5Ui.js";

function catalog(over: Partial<ModelCatalogView> = {}): ModelCatalogView {
  return {
    harness: "codex",
    instance_id: null,
    accepts_model: true,
    handfill_allowed: true,
    handfill_note: "手填的模型没人核对过，写错要等真跑才知道。",
    entries: [],
    fetched_at: null,
    unavailable_reason: "还没登录，官方目录拉不到。手填照样能用。",
    catalog_source: "official_api",
    catalog_note: "官方接口",
    ...over,
  } as ModelCatalogView;
}

describe("A5 模型选择器", () => {
  it("BUG-A5-1：目录为空也给手填，还说清为什么空", () => {
    const html = renderToStaticMarkup(<ModelPicker catalog={catalog()} value={null} onChange={() => undefined} />);
    expect(html).toContain("手填模型 ID");
    expect(html).toContain("官方目录拉不到");
    expect(html).not.toContain("disabled=\"\"");
  });

  it("传不进模型的家（dsh）不给框，说明模型住哪", () => {
    const html = renderToStaticMarkup(
      <ModelPicker
        catalog={catalog({ harness: "dsh", accepts_model: false, handfill_allowed: false, unavailable_reason: "dsh 没有 --model，模型写在槽位 profile 里。" })}
        value={null}
        onChange={() => undefined}
      />,
    );
    expect(html).not.toContain("<select");
    expect(html).not.toContain("<input");
    expect(html).toContain("槽位 profile");
  });

  it("手填值持续标未验证；目录条目带来源和上下文", () => {
    const withEntries = catalog({
      unavailable_reason: null,
      fetched_at: new Date().toISOString(),
      entries: [{ id: "MiniMax-M4", label: "MiniMax-M4", source: "provider_models", context_tokens: 512000, max_output_tokens: 128000, multimodal: true, efforts: [] }],
    });
    const hand = renderToStaticMarkup(<ModelPicker catalog={withEntries} value="我瞎写的" onChange={() => undefined} />);
    expect(hand).toContain("手填 · 未验证");
    expect(hand).toContain("供应商目录");
    expect(hand).toContain("上下文 512k");
    expect(hand).toContain("多模态");
    expect(modelVerification("MiniMax-M4", withEntries.entries)).toBe("catalog");
    expect(modelVerification("我瞎写的", withEntries.entries)).toBe("handfilled");
  });
});

describe("A5 凭据与设置逻辑", () => {
  it("Key 只显示末四位，输入框是密码框且永远从空开始", () => {
    const html = renderToStaticMarkup(
      <CredentialField credential={{ set: true, last4: "9876", version: 2 }} busy={false} onSave={async () => true} onClear={async () => undefined} />,
    );
    expect(html).toContain("····9876");
    expect(html).toContain('type="password"');
    expect(html).toContain('value=""');
    expect(html).toContain("旧的不会显示");
    expect(credentialLabel(null)).toBe("未设置");
    expect(credentialLabel(null, "none")).toBe("不需要 Key");
  });

  it("未保存条只在脏的时候出现；脏检查按值比", () => {
    expect(renderToStaticMarkup(<UnsavedBar dirty={false} busy={false} onSave={() => undefined} onDiscard={() => undefined} />)).toBe("");
    expect(renderToStaticMarkup(<UnsavedBar dirty busy={false} onSave={() => undefined} onDiscard={() => undefined} />)).toContain("有未保存的改动");
    expect(dirtyFields({ a: 1, b: null }, { a: 1, b: "x" })).toEqual(["b"]);
  });

  it("设置搜索能找到连接测试和凭据；危险权限认得出来", () => {
    expect(searchSettings("真实调用").some((e) => e.title.includes("三档"))).toBe(true);
    expect(searchSettings("minimax").length).toBeGreaterThan(0);
    expect(searchSettings("")).toEqual([]);
    expect(isDangerousPermission("bypassPermissions")).toBe(true);
    expect(isDangerousPermission("read-only")).toBe(false);
    expect(permissionNote("codex", "workspace-write")).toContain("审批收件箱"); // A7 已接回，不再写「写死 never」
    expect(permissionNote("dsh", "没登记的")).toContain("还没登记");
  });
});
