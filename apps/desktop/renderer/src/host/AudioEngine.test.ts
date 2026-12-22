import { describe, expect, it, vi } from "vitest";
import { UI_PACK_SOUND_KEYS, type UiPackAudio } from "@nexuscore/contracts";
import { AudioEngine } from "./AudioEngine.js";
import { parseAppearance } from "../lib/appearance.js";

const enabled = { soundEnabled: true, hoverSound: true, soundVolume: 1 };
const audio: UiPackAudio = {
  volume: 1, assets: { tone: "ui/音 效.ogg" }, fallbacks: { tone: "ui/tone.mp3" },
  bindings: Object.fromEntries(UI_PACK_SOUND_KEYS.map((key) => [key, "tone"])),
};
function setup() {
  const nodes: HTMLAudioElement[] = [];
  let time = 0;
  const play = vi.fn(async () => {});
  const engine = new AudioEngine(() => {
    const node = { pause: vi.fn(), removeAttribute: vi.fn(), load: vi.fn(), play } as unknown as HTMLAudioElement;
    nodes.push(node);
    return node;
  }, () => time);
  const pack = { id: "my.pack", generation: 4, audio };
  engine.activate(pack, enabled);
  return { nodes, play, engine, pack, advance: (ms: number) => { time += ms; } };
}
describe("宿主音频引擎", () => {
  it("十连击、60ms 边界与并发四路，结束后释放名额", () => {
    const { engine, nodes, advance } = setup();
    for (let i = 0; i < 10; i++) engine.play("click");
    expect(nodes).toHaveLength(1);
    advance(59);
    engine.play("click");
    expect(nodes).toHaveLength(1);
    advance(1);
    engine.play("click");
    engine.play("hover");
    engine.play("notify");
    engine.play("error");
    expect(nodes).toHaveLength(4);
    expect(nodes.map((n) => n.volume)).toEqual([.35, .35, .1, .7]);
    nodes[0]!.onended?.(new Event("ended"));
    engine.play("error");
    expect(nodes).toHaveLength(5);
    expect(nodes[4]!.src).toBe("/api/v1/ui-packs/my.pack/files/ui/%E9%9F%B3%20%E6%95%88.ogg?gen=4");
  });
  it("用户音量乘以包增益和分类上限，禁悬停与静音立即停播", () => {
    const { engine, nodes, pack } = setup();
    engine.activate({ ...pack, audio: { ...audio, volume: .5 } }, { ...enabled, soundVolume: .5 });
    engine.play("success");
    engine.play("hover");
    expect(nodes.map((n) => n.volume)).toEqual([.175, .025]);
    engine.update({ ...enabled, hoverSound: false });
    expect(nodes[1]!.pause).toHaveBeenCalledOnce();
    expect(nodes[0]!.volume).toBe(.35);
    engine.update({ ...enabled, soundEnabled: false });
    expect(nodes[0]!.pause).toHaveBeenCalledOnce();
    engine.play("notify");
    expect(nodes).toHaveLength(2);
  });
  it("短音自然结束时释放名额，不用 load 清掉正在输出的尾音", () => {
    const { engine, nodes } = setup();
    engine.play("hover");
    const hover = nodes[0]!;
    hover.onended?.(new Event("ended"));
    engine.dispose();
    expect(hover.onended).toBeNull();
    expect(hover.pause).not.toHaveBeenCalled();
    expect(hover.load).not.toHaveBeenCalled();
    expect(hover.removeAttribute).not.toHaveBeenCalled();
  });
  it("默认悬停关，启动只响一次，视频可禁自动启动音", () => {
    const { engine, pack, advance, nodes } = setup();
    engine.update(parseAppearance(null));
    engine.play("hover");
    engine.ready();
    advance(5000);
    engine.ready();
    engine.activate({ ...pack, audio: { ...audio, skip_auto_boot: true } }, enabled);
    engine.ready();
    expect(nodes).toHaveLength(1);
    expect(nodes[0]!.pause).toHaveBeenCalledOnce();
  });
  it("自动播放被拒后重试一次，切换或静音清空重试", async () => {
    const { engine, pack, nodes, play } = setup();
    play.mockRejectedValueOnce({ name: "NotAllowedError" });
    engine.ready();
    await Promise.resolve();
    engine.retry();
    engine.retry();
    expect(nodes).toHaveLength(2);
    play.mockRejectedValueOnce({ name: "NotAllowedError" });
    engine.play("notify");
    await Promise.resolve();
    engine.update({ ...enabled, soundEnabled: false });
    engine.update(enabled);
    engine.retry();
    expect(nodes).toHaveLength(3);
    play.mockRejectedValueOnce({ name: "NotAllowedError" });
    engine.play("error");
    engine.activate(pack, enabled);
    await Promise.resolve();
    engine.retry();
    expect(nodes).toHaveLength(4);
  });
  it("解码失败仅尝试清单中的备用编码，卸载时停止全部", async () => {
    const { engine, nodes, play } = setup();
    play.mockRejectedValueOnce({ name: "NotSupportedError" });
    engine.play("tab-switch");
    await Promise.resolve();
    expect(nodes[0]!.src).toContain("ui/tone.mp3");
    expect(play).toHaveBeenCalledTimes(2);
    engine.dispose();
    expect(nodes[0]!.pause).toHaveBeenCalledOnce();
    engine.play("click");
    expect(nodes).toHaveLength(1);
  });
});

it("全新安装先播视频，激活和音量更新不重播，被策略拒绝后一直保留静音", () => {
  const engine = new AudioEngine();
  const video = { pause: vi.fn(), removeAttribute: vi.fn(), load: vi.fn() } as unknown as HTMLVideoElement;
  engine.update(enabled);
  engine.attachVideo(video);
  expect(video.muted).toBe(false);
  expect(video.volume).toBeCloseTo(.7);
  engine.activate({ id: "nexus-theme-ember", generation: 1, audio: { ...audio, skip_auto_boot:true } }, enabled);
  engine.ready();
  expect(video.pause).not.toHaveBeenCalled();
  engine.update({ ...enabled, soundEnabled:false });
  expect(video.muted).toBe(true);
  engine.update(enabled);
  expect(video.muted).toBe(false);
  engine.silenceVideo(video);
  engine.update({ ...enabled, soundVolume:.8 });
  expect(video.muted).toBe(true);
  expect(video.volume).toBeCloseTo(.56);
  engine.stopIntro();
  engine.dispose();
  expect(video.pause).toHaveBeenCalledOnce();
});
