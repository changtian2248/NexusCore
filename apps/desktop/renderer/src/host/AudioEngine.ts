import { UI_PACK_SOUND_KEYS, type UiPackAudio, type UiPackSoundKey } from "@nexuscore/contracts";

export interface AudioSettings {
  soundEnabled: boolean;
  soundVolume: number;
  hoverSound: boolean;
}
interface AudioPack {
  id: string;
  generation: number;
  audio?: UiPackAudio | undefined;
}
const LIMITS: Record<UiPackSoundKey, number> = {
  boot: .7, click: .35, hover: .1, "tab-switch": .35, notify: .7, success: .7, error: .7,
};
type Channel = { key: UiPackSoundKey; node: HTMLMediaElement; video: boolean; policyMuted?: boolean };

export function packFileUrl(pack: AudioPack, path: string): string {
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  return `/api/v1/ui-packs/${encodeURIComponent(pack.id)}/files/${encoded}?gen=${pack.generation}`;
}

/** 每个宿主一个实例。只认激活清单的符号绑定，永远不把消息里的路径当 URL。 */
export class AudioEngine {
  private pack: AudioPack | null = null;
  private settings: AudioSettings = { soundEnabled: false, soundVolume: 0, hoverSound: false };
  private channels = new Set<Channel>();
  private last = new Map<UiPackSoundKey, number>();
  private pending: UiPackSoundKey | null = null;
  private autoPlayed = false;
  private readyPending = false;

  constructor(
    private readonly makeAudio = () => new Audio(),
    private readonly now = () => performance.now(),
  ) {}

  activate(pack: AudioPack, settings: AudioSettings): void {
    // 全新桌面首次播放可先于活动包响应。此时保留已有的视频通道。
    if (this.pack) this.dispose();
    this.pack = pack;
    this.update(settings);
    if (this.readyPending) {
      this.readyPending = false;
      this.ready();
    }
  }

  private gain(key: UiPackSoundKey): number {
    const { soundEnabled, hoverSound, soundVolume } = this.settings;
    if (!soundEnabled || (key === "hover" && !hoverSound)) return 0;
    const gain = soundVolume * (this.pack?.audio?.volume ?? 1);
    return Number.isFinite(gain) ? LIMITS[key] * Math.max(0, Math.min(1, gain)) : 0;
  }

  update(settings: AudioSettings): void {
    this.settings = settings;
    if (this.pending && !this.gain(this.pending)) this.pending = null;
    for (const channel of this.channels) {
      const gain = this.gain(channel.key);
      if (channel.video) channel.node.muted = !gain || !!channel.policyMuted;
      if (!gain && !channel.video) this.release(channel);
      else channel.node.volume = gain;
    }
  }

  /** 视频也占一路。静音保留画面，跳过时由启动屏负责卸载。 */
  attachVideo(node: HTMLVideoElement): () => void {
    const channel: Channel = { node, key: "boot", video: true };
    if (this.channels.size >= 4) { node.muted = true; return () => {}; }
    this.channels.add(channel);
    this.update(this.settings);
    return () => { this.channels.delete(channel); };
  }

  silenceVideo(node: HTMLVideoElement): void {
    for (const channel of this.channels) {
      if (channel.node === node) channel.policyMuted = true;
    }
    node.muted = true;
  }

  ready(): void {
    if (this.autoPlayed) return;
    if (this.pack === null) {
      this.readyPending = true;
      return;
    }
    this.autoPlayed = true;
    if (!this.pack.audio?.skip_auto_boot) this.play("boot");
  }

  play(key: UiPackSoundKey): void {
    const id = this.pack?.audio?.bindings[key];
    if (id) this.start(key, id);
  }

  /** 仅宿主启动屏持有已校验的 boot.sound；包消息没有选资产的接口。 */
  playIntro(asset: string): void { this.start("boot", asset); }

  private start(key: UiPackSoundKey, id: string): void {
    const pack = this.pack;
    const audio = pack?.audio;
    const gain = this.gain(key);
    if (!pack || !audio || !gain || !UI_PACK_SOUND_KEYS.includes(key) || !Object.hasOwn(audio.assets, id)) return;
    const path = audio.assets[id];
    const at = this.now();
    if (!path || at - (this.last.get(key) ?? -Infinity) < 60 || this.channels.size >= 4) return;
    this.last.set(key, at);
    let node: HTMLAudioElement;
    try { node = this.makeAudio(); } catch { return; }
    const channel = { key, node, video: false };
    this.channels.add(channel);
    node.volume = gain;
    // ended 表示媒体时钟到头，输出设备仍可能在排空缓冲区。此时直接
    // 清理引用，让浏览器正常收尾。中途静音、切包和跳过仍走强制停止。
    node.onended = () => {
      node.onended = null;
      this.channels.delete(channel);
    };
    const attempt = (file: string, fallback?: string) => {
      const failed = (error: unknown) => {
        if (!this.channels.has(channel)) return;
        if ((error as { name?: string } | null)?.name === "NotAllowedError") {
          // 只保留下一次手势可重试的一声。切包、跳过和静音会清掉它。
          this.pending = key;
          console.debug("[NexusCore] Audio deferred until user interaction.");
        } else if (fallback) {
          attempt(fallback);
          return;
        }
        this.release(channel);
      };
      try {
        node.src = packFileUrl(pack, file);
        void node.play().catch(failed);
      } catch (error) { failed(error); }
    };
    attempt(path, audio.fallbacks?.[id]);
  }

  retry(): void {
    const key = this.pending;
    this.pending = null;
    if (key) { this.last.delete(key); this.play(key); }
  }

  private release(channel: Channel): void {
    if (!this.channels.delete(channel)) return;
    const { node } = channel;
    node.onended = null;
    node.pause();
    node.removeAttribute("src");
    node.load();
  }

  stopIntro(): void {
    if (this.pending === "boot") this.pending = null;
    for (const channel of this.channels) if (channel.key === "boot") this.release(channel);
  }

  dispose(): void {
    this.pack = null;
    this.pending = null;
    this.autoPlayed = false;
    this.readyPending = false;
    this.last.clear();
    for (const channel of this.channels) this.release(channel);
  }
}
