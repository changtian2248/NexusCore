import { useEffect, useRef, useState } from "react";
import type { UiPackActive } from "@nexuscore/contracts";
import { packFileUrl, type AudioEngine } from "../../host/AudioEngine.js";
import { LogoMark } from "../../components/Icons.js";
import { hostText } from "../../host/HostApp.strings.js";
import localFilm from "./assets/boot/ember.mp4?url";
import hold from "./assets/boot/hold.webp";
import manifest from "./nexus-ui-pack.json";

function filmSource(active: UiPackActive | null, short: boolean) {
  const m = active?.manifest;
  const boot = m?.schema_version === 2 ? m.boot : undefined;
  // 重启用同一压制片在 10.8s 关键帧无损截出的 72 帧。新窗口的首次播放才可能先于服务。
  const url = active && boot?.asset
    ? packFileUrl(active, short ? manifest.meta.short_asset : boot.asset)
    : localFilm;
  const end = boot?.end_ms ?? manifest.boot.end_ms;
  const holdAt = boot?.hold_start_ms ?? manifest.boot.hold_start_ms;
  const tail = boot?.short_start_ms ?? manifest.boot.short_start_ms;
  const start = short ? tail : 0;
  return {
    url, start, hold: holdAt-start, fallbackDuration: end-tail,
    poster: active && boot?.poster ? packFileUrl(active, boot.poster) : hold,
  };
}

type State = "loading" | "playing" | "hold" | "fallback";

/** 工作台载入与本地影片播放并行。保留首次选定的片源，服务就绪时不换 src、不重播。 */
export function EmberBoot({ audio, short, active, onEnd }: {
  audio: AudioEngine;
  short: boolean;
  active: UiPackActive | null;
  onEnd: () => void;
}) {
  const [film] = useState(() => filmSource(active, short));
  const video = useRef<HTMLVideoElement>(null);
  const onEndRef = useRef(onEnd);
  onEndRef.current = onEnd;
  const [show, setShow] = useState<State>("loading");
  useEffect(() => {
    const node = video.current;
    if (!node) return;
    const controller = new AbortController();
    const { signal } = controller;
    const reader = new FileReader();
    const detach = audio.attachVideo(node);
    let finished = false;
    let objectUrl: string | undefined;
    let timer = 0;
    let guard = 0;
    let progress = -1;
    const finish = () => {
      if (signal.aborted || finished) return;
      finished = true;
      window.clearTimeout(guard);
      node.pause();
      setShow("hold");
      onEndRef.current();
    };
    const fallback = () => {
      if (signal.aborted || finished || timer) return;
      window.clearTimeout(guard);
      detach();
      node.pause();
      node.removeAttribute("src");
      setShow("fallback");
      audio.play("boot");
      timer = window.setTimeout(finish, film.fallbackDuration);
    };
    const play = async () => {
      if (signal.aborted || finished || timer) return;
      try {
        await node.play();
      } catch (e) {
        if (signal.aborted || finished || timer) return;
        if (!(e instanceof DOMException && e.name === "NotAllowedError")) return fallback();
        // 普通浏览器可能要求先有手势。不要在用户已经跳过后补播片头。
        audio.silenceVideo(node);
        try { await node.play(); } catch { fallback(); }
      }
    };
    // 慢机器解码、窗口最小化或短暂的 IO 等待会让媒体时钟落后。
    // 只在播放真正停滞时收尾，不能按墙钟在画面仍前进时切断影片。
    const watchProgress = () => {
      if (signal.aborted || finished || timer) return;
      if (node.currentTime <= progress) return;
      progress = node.currentTime;
      window.clearTimeout(guard);
      guard = window.setTimeout(finish, 5000);
    };
    guard = window.setTimeout(fallback, 5000);
    node.addEventListener("error", fallback, { signal });
    node.addEventListener("loadedmetadata", play, { once: true, signal });
    node.addEventListener("playing", () => {
      if (timer || finished) { node.pause(); return; }
      watchProgress();
      setShow(node.currentTime * 1000 >= film.hold ? "hold" : "playing");
    }, { signal });
    // 原片最后几帧已淡到黑。保留定版亮度，同时让 AAC 收尾自然播完。
    node.addEventListener("timeupdate", () => {
      watchProgress();
      if (node.currentTime * 1000 >= film.hold && !timer) setShow("hold");
    }, { signal });
    node.addEventListener("ended", finish, { once: true, signal });

    // 当前包路由对 Range 返回 200，WebKitGTK 也无法可靠地 seek blob: MP4。
    // Chromium / WebView2 直接交给对象 URL，避免复制整片的 base64。
    // WebKit 使用内存内的 data URL，片源和音量都由宿主掌管。
    reader.onload = () => { if (!signal.aborted && !timer) node.src = String(reader.result); };
    reader.onerror = fallback;
    void fetch(film.url, { signal }).then(async response => {
      if (!response.ok) return fallback();
      const data = new Blob([await response.arrayBuffer()], { type: "video/mp4" });
      if (signal.aborted || timer) return;
      if ("chrome" in window) {
        objectUrl = URL.createObjectURL(data);
        node.src = objectUrl;
      } else reader.readAsDataURL(data);
    }).catch(fallback);
    return () => {
      controller.abort();
      reader.abort();
      window.clearTimeout(guard);
      window.clearTimeout(timer);
      detach();
      node.pause();
      node.removeAttribute("src");
      node.load();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [audio, film]);
  return <div className="ember-film" aria-hidden="true" data-state={show} data-start-ms={film.start}>
    {!short && show === "loading" && <div className="ember-wait">
      <LogoMark size={58} /><span>{hostText.loadingTheInterface}</span>
    </div>}
    <img className="ember-hold" alt="" src={film.poster}
      onError={e => { if (e.currentTarget.src !== new URL(hold, document.baseURI).href) e.currentTarget.src = hold; }} />
    <video ref={video} playsInline preload="auto" disablePictureInPicture />
  </div>;
}
