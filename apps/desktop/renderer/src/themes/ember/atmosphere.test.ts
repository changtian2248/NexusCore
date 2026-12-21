import { describe, expect, it } from "vitest";
import { atmosphere, fieldPlan, follow, proximity, words } from "./atmosphere.js";

const sample = (h: number, m: number) => atmosphere(new Date(2026, 5, 1, h, m));

describe("Ember", () => {
  it("uses local clock, including night across midnight", () => {
    expect(sample(6, 0)).toMatchObject({ name:"dawn", brightness:.03, strength:.7, dots:.06, speed:1 });
    expect(sample(14, 0)).toMatchObject({ name:"day", strength:1, dots:.10, speed:1, green:122 });
    expect(sample(19, 0)).toMatchObject({ name:"dusk", strength:.85, dots:.08, redShift:8 });
    expect(sample(19, 0).green).toBeLessThan(sample(14, 0).green);
    expect(sample(21, 20)).toMatchObject({ name:"night", dots:.04, speed:.6 });
    expect(sample(23, 59)).toEqual(sample(0, 0));
  });
  it.each([5, 8, 18, 21])("smooths every attribute for 20 minutes starting at %i:00", hour => {
    const before = sample(hour-1, 59), from = sample(hour, 0), halfway = sample(hour, 10), to = sample(hour, 20);
    expect(halfway.mix).toBeCloseTo(.5);
    for (const key of ["strength","dots","speed","brightness","redShift"] as const) {
      expect(before[key]).toBeCloseTo(from[key]);
      expect(halfway[key]).toBeCloseTo((from[key]+to[key])/2);
      expect(to[key]).toBeCloseTo(sample(hour,45)[key]);
    }
  });
  it("removes all moving layers first for accessibility and then for battery or two cores", () => {
    const motion = { reduceMotion: false, motionIntensity: 2 } as const;
    expect(fieldPlan(motion,4)).toEqual({ mode:"full", spacing:28, tracks:8, halo:260, wordsAlpha:.09 });
    expect(fieldPlan({ ...motion, motionIntensity:3 },4)).toMatchObject({ tracks:12, halo:340, wordsAlpha:.18 });
    const low = { mode:"low", spacing:48, tracks:3, halo:0, wordsAlpha:0 };
    expect(fieldPlan({ ...motion, motionIntensity:3 },2)).toEqual(low);
    expect(fieldPlan({ ...motion, powerSaver:true },16)).toEqual(low);
    expect(fieldPlan({ ...motion, motionIntensity:1 },4)).toEqual({ ...low, tracks:0 });
    for (const motionIntensity of [0,1,2,3] as const) {
      expect(fieldPlan({ ...motion, motionIntensity, reduceMotion:true },8)).toMatchObject({
        mode:"static", halo:0, tracks:0, wordsAlpha:0,
      });
    }
  });
  it("uses a 120ms time constant independent of frame rate, with a bounded dot radius", () => {
    expect(follow(120)).toBeCloseTo(1-Math.exp(-1));
    expect(1-follow(120)).toBeCloseTo((1-follow(20))**6);
    expect(follow(0)).toBe(0);
    expect([0,55,110,220,300].map(proximity)).toEqual([1,.75,.5,0,0]);
    expect(new Set(words).size).toBe(20);
  });
});
