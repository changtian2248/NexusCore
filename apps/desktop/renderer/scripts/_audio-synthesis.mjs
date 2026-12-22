// 合成基元用秒、Hz 和线性振幅。统一按峰值校准，避免短提示音之间响度悬殊。
import { spawnSync } from "node:child_process";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

export const rate = 44100;
const root = fileURLToPath(new URL("../src/themes/", import.meta.url));
export const sine = (turns) => Math.sin(2 * Math.PI * turns);
export const env = (t, duration, attack, release) => {
  if (t <= 0 || t >= duration) return 0;
  const edge = Math.min(1, t / attack, (duration - t) / release);
  return sine(edge / 4) ** 2;
};
export const line = (t, from, to, duration) => {
  const ramp = Math.min(duration, Math.max(0, t));
  return from * ramp + (to - from) * ramp * ramp / (2 * duration) + (t - ramp) * to;
};
export function noise(seed) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2147483648 - 1;
  };
}
export function lowpass(hz) {
  let last = 0;
  const alpha = 1 - Math.exp(-2 * Math.PI * hz / rate);
  return (value) => last += (value - last) * alpha;
}
export function pluck(hz, seed) {
  const random = noise(seed);
  const buffer = Float64Array.from({ length: Math.round(rate / hz - .5) }, random);
  let pos = 0;
  return () => {
    const current = buffer[pos];
    const next = (pos + 1) % buffer.length;
    buffer[pos] = .989 * (current + buffer[next]) / 2;
    pos = next;
    return current;
  };
}
function waveform(samples, gain) {
  const wav = Buffer.alloc(44 + samples.length * 2);
  wav.write("RIFF");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  samples.forEach((v, i) => wav.writeInt16LE(Math.round(v * gain * 32767), 44 + i * 2));
  return wav;
}
function ffmpeg(args, input) {
  const res = spawnSync("ffmpeg", ["-nostdin", "-v", "error", "-y", ...args], { input, maxBuffer: 4 * 1024 * 1024 });
  if (res.status !== 0) throw res.error ?? new Error(res.stderr.toString());
  return res.stdout;
}
const peakOf = samples => samples.reduce((max, v) => Math.max(Math.abs(v), max), 0);
export const seconds = t => Math.round(t * rate);
export const render = (duration, synth) => Float64Array.from({ length: seconds(duration) }, (_, i) => synth(i / rate, i));
export function echoes(dry, taps) {
  const wet = dry.slice();
  for (const [delay, gain] of taps) {
    const offset = seconds(delay);
    for (let i = offset; i < wet.length; i++) wet[i] += dry[i - offset] * gain;
  }
  return wet;
}
export function sound(skin, id, duration, db, synth, taps = []) {
  const samples = echoes(render(duration, synth), taps);
  const peak = peakOf(samples);
  if (!Number.isFinite(peak) || peak === 0) throw new Error("Bad samples: " + id);
  const target = 10 ** (db / 20);
  const dir = path.join(root, skin, "assets", "sounds");
  mkdirSync(dir, { recursive: true });
  for (const ext of skin === "plain" ? ["wav"] : ["ogg", "mp3"]) {
    const file = path.join(dir, id + "." + ext);
    let gain = target / peak;
    let measured;
    // 以解码后的峰值为准。补偿有损编码对短音包络造成的增益偏移。
    for (let attempt = 0; attempt < 5; attempt++) {
      const audio = waveform(samples, gain);
      if (ext === "wav") writeFileSync(file, audio);
      else ffmpeg(["-fflags", "+bitexact", "-i", "pipe:0", "-map_metadata", "-1", "-flags:a", "+bitexact",
        ...(ext === "ogg" ? ["-c:a", "libvorbis", "-q:a", "5"] : ["-c:a", "libmp3lame", "-b:a", "128k"]), file], audio);
      const pcm = ffmpeg(["-i",file,"-f","f32le","pipe:1"]);
      const actual = peakOf(new Float32Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 4));
      measured = 20 * Math.log10(actual);
      if (Math.abs(measured - db) <= .12) break;
      gain *= target / actual;
    }
    if (!Number.isFinite(measured) || Math.abs(measured - db) > .5) throw new Error("Level mismatch: " + id);
    console.log(skin, id + "." + ext, Math.round(duration * 1000) + "ms", measured.toFixed(2) + " dBFS", statSync(file).size + " bytes");
  }
}
