import type { Motion } from "../runtime.js";

export const words = [
  "memory", "harness", "team.sync", "mission", "session", "inbox", "approval", "ledger", "handoff", "dream",
  "scope", "token", "receipt", "canary", "worktree", "ui-pack", "capability", "bridge", "sandbox", "snapshot",
] as const;
export const gridOrigin = 14;
export const dotReach = 220;
export const pointerLagMs = 120;

export function fieldPlan(motion: Motion, cores: number) {
  const level = motion.reduceMotion ? 0 : motion.motionIntensity;
  const sparse = level <= 1 || !!motion.powerSaver || cores <= 2;
  const vivid = !sparse && level === 3;
  return {
    mode: level === 0 ? "static" : sparse ? "low" : "full",
    spacing: sparse ? 48 : 28,
    tracks: level < 2 ? 0 : sparse ? 3 : vivid ? 12 : 8,
    halo: sparse ? 0 : vivid ? 340 : 260,
    wordsAlpha: sparse ? 0 : vivid ? .18 : .09,
  } as const;
}

const times = [
  { hour: 5, name: "dawn", brightness: .03, strength: .7, dots: .06, redShift: 0, speed: 1 },
  { hour: 8, name: "day", brightness: 0, strength: 1, dots: .10, redShift: 0, speed: 1 },
  { hour: 18, name: "dusk", brightness: 0, strength: .85, dots: .08, redShift: 8, speed: 1 },
  { hour: 21, name: "night", brightness: -.012, strength: .64, dots: .04, redShift: 0, speed: .6 },
] as const;

/** 时区与夏令时均由本机提供。跨界的前 20 分钟沿用上一段到当前段的线性混合。 */
export function atmosphere(date: Date) {
  const minutes = date.getHours() * 60 + date.getMinutes() + date.getSeconds() / 60;
  let index = times.length - 1;
  for (let i=0; i<times.length; i++) if (minutes >= times[i]!.hour * 60) index = i;
  const now = times[index]!;
  const last = times[(index + times.length - 1) % times.length]!;
  const mix = Math.min(1, ((minutes - now.hour * 60 + 1440) % 1440) / 20);
  const blend = (key: "brightness" | "strength" | "dots" | "redShift" | "speed") =>
    mix === 1 ? now[key] : last[key] + (now[key] - last[key]) * mix;
  const redShift = blend("redShift");
  return {
    name: now.name, mix, brightness: blend("brightness"), strength: blend("strength"),
    dots: blend("dots"), redShift, speed: blend("speed"),
    // 将橙色沿色相环朝红色偏 8°，保留红蓝通道和饱和度。
    green: Math.round(122 - (255 - 41) * redShift / 60),
  };
}

export function proximity(distance: number) { return Math.max(0, 1 - distance / dotReach); }
export function follow(deltaMs: number) { return -Math.expm1(-deltaMs / pointerLagMs); }
