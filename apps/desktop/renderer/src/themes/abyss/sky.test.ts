import { describe, expect, it } from "vitest";
import { layers, meteorDelay, skyMode, starRandom } from "./sky.js";

describe("Abyss sky", () => {
  it("uses one slow layer on two cores, low intensity or battery saver", () => {
    const motion = { reduceMotion: false, motionIntensity: 2 } as const;
    expect(layers.map(l => [l.count, l.speed])).toEqual([[80, 4], [50, 9], [25, 16]]);
    expect(skyMode(motion, 4)).toBe("full");
    expect(skyMode({ ...motion, motionIntensity: 3 }, 4)).toBe("full");
    expect(skyMode(motion, 2)).toBe("low");
    expect(skyMode({ ...motion, motionIntensity: 1 }, 4)).toBe("low");
    expect(skyMode({ ...motion, powerSaver: true }, 4)).toBe("low");
    expect(skyMode({ ...motion, motionIntensity: 0 }, 4)).toBe("static");
    expect(skyMode({ ...motion, reduceMotion: true }, 2)).toBe("static");
  });
  it("keeps 10000 seeded meteor intervals inside the inclusive 25–40s window", () => {
    const random = starRandom(7319);
    const delays = Array.from({ length: 10000 }, () => meteorDelay(random));
    expect(Math.min(...delays)).toBeGreaterThanOrEqual(25000);
    expect(Math.max(...delays)).toBeLessThanOrEqual(40000);
    expect(new Set(delays).size).toBeGreaterThan(4000);
  });
});
