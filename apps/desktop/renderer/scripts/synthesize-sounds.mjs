#!/usr/bin/env node
// 离线合成。只在修改声音设计时运行，发行构建直接带上已核对的文件。
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const rate = 44100;
const root = fileURLToPath(new URL("../src/themes/", import.meta.url));
const sine = (turns) => Math.sin(2 * Math.PI * turns);
const env = (t, duration, attack, release) => {
  if (t <= 0 || t >= duration) return 0;
  const edge = Math.min(1, t / attack, (duration - t) / release);
  return sine(edge / 4) ** 2;
};

function sound(skin, id, duration, db, synth) {
  const samples = Float64Array.from({ length: Math.round(rate * duration) }, (_, i) => synth(i / rate, i));
  const peak = samples.reduce((p, v) => Math.max(Math.abs(v), p), 0);
  if (!Number.isFinite(peak) || peak === 0) throw new Error("Bad samples: " + id);
  const gain = 10 ** (db / 20) / peak;
  const dir = path.join(root, skin, "assets", "sounds");
  mkdirSync(dir, { recursive: true });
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
  writeFileSync(path.join(dir, id + ".wav"), wav);
  console.log(skin, id, duration, db + " dBFS", wav.length + " bytes");
}

// 两个单音靠音高区分。PCM 短片没有编码器延迟，也不需要备用编码。
sound("plain", "notify", .088, -14, (t) => sine(740 * t) * env(t, .088, .006, .075));
sound("plain", "error", .112, -14, (t) => sine(330 * t) * env(t, .112, .006, .093));
