// 在真实 HTMLMediaElement 上旁听事件。play 本身仍交给浏览器，保留原 Promise 和自动播放策略。
export async function observeMedia(browser) {
  await browser.send("Page.addScriptToEvaluateOnNewDocument", { source: `
    if (window === window.top) {
      window.mediaLog = [];
      const play = HTMLMediaElement.prototype.play;
      const observed = new WeakSet();
      HTMLMediaElement.prototype.play = function (...args) {
        const record = type => mediaLog.push({ type, file: this instanceof HTMLVideoElement ? "Ember" : (this.currentSrc || this.src).split("/").at(-1).split("?")[0],
          startMs:this.closest(".ember-film")?.dataset.startMs, width:this.videoWidth,
          totalFrames:this.getVideoPlaybackQuality?.().totalVideoFrames, droppedFrames:this.getVideoPlaybackQuality?.().droppedVideoFrames,
          volume: this.volume, muted: this.muted, duration: this.duration, time: this.currentTime, at: performance.now() });
        if (!observed.has(this)) {
          observed.add(this);
          for (const name of ["playing", "ended", "error", "pause", "volumechange"])
            this.addEventListener(name, () => record(name), {capture:true});
        }
        record("play");
        const result = Reflect.apply(play, this, args);
        result.catch(e => record(e.name));
        return result;
      };
    }
  ` });
}
