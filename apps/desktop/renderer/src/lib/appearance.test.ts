import { describe, expect, it } from "vitest";
import { forSkin, parseAppearance } from "./appearance.js";

describe("Plain preferences", () => {
  it("keeps Plain compact and silent until explicitly changed", () => {
    const saved = parseAppearance({});
    expect(forSkin(saved, "plain")).toMatchObject({ density: "compact", soundEnabled: false });
    expect(forSkin(saved, "ember")).toMatchObject({ density: "comfortable", soundEnabled: true });
    expect(forSkin(parseAppearance({ plainSoundEnabled: true, plainDensity: "comfortable" }), "plain"))
      .toMatchObject({ soundEnabled: true, density: "comfortable" });
  });
  it("honours global mute and rejects malformed values", () => {
    expect(forSkin(parseAppearance({ soundEnabled: false, plainSoundEnabled: true }), "plain").soundEnabled).toBe(false);
    expect(forSkin(parseAppearance({ plainSoundEnabled: "true", plainDensity: "other" }), "plain"))
      .toMatchObject({ density: "compact", soundEnabled: false });
  });
});
