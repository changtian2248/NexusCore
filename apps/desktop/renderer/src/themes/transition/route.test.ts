import { it, expect } from "vitest";
import { routePlan } from "./route.js";
import { introVariant } from "../../host/ThemeBoot.js";
import { parseAppearance } from "../../lib/appearance.js";

it("leaves Plain and non-themed workspaces immediate", () => {
  expect(routePlan("plain", 3)).toBeUndefined();
  expect(routePlan("custom", 3)).toBeUndefined();
  expect(routePlan(null, 3)).toBeUndefined();
});
it("reduces warp to opacity only and omits the flash at level one", () => {
  expect(routePlan("abyss", 3)).toMatchObject({ duration: 320, exit: 150, effect: "warp" });
  expect(routePlan("abyss", 1)?.effect).toBeUndefined();
  expect(routePlan("abyss", 0)).toEqual({ duration: 150, exit: 75, old: {}, next: {} });
});
it("plays the long intro once per animated theme, and never over a static preference", () => {
  const data = { ...parseAppearance({ bootSeen: ["abyss", "abc", "abyss"] }), intensity: 2 as const };
  expect(data.bootSeen).toEqual(["abyss"]);
  expect(introVariant("abyss", data)).toBe("short");
  expect(introVariant("ember", data)).toBe("full");
  expect(introVariant("abyss", { ...data, bootMode:"always" })).toBe("full");
  expect(introVariant("abyss", { ...data, bootMode:"off" })).toBeNull();
  expect(introVariant("ember", { ...data, intensity: 0 })).toBeNull();
});

it("links the Ember scan to both legs, omitting the scan and then the transform as motion is reduced", () => {
  const edge = { transform:"scale(.98)", filter:"blur(2px)" };
  expect(routePlan("ember", 3)).toEqual({ duration:280, exit:120, effect:"scan", old:edge, next:edge });
  expect(routePlan("ember", 2)).toEqual(routePlan("ember", 3));
  expect(routePlan("ember", 1)?.effect).toBeUndefined();
  expect(routePlan("ember", 0)).toEqual({ duration:120, exit:60, old:{}, next:{} });
});
