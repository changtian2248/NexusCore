import { ERROR_CODES, UI_PACK_AUDIO_LIMITS, loc, type UiPackManifest } from "@nexuscore/contracts";
import { extname } from "node:path";
import { HttpError } from "../errors.js";

function reject(name: string, zh: string, en: string): never {
  throw new HttpError(ERROR_CODES.UI_PACK_INVALID, loc(`${zh}：${name}`, `${en}: ${name}`), null);
}

// 签名和容器检查放在落盘前。真正解码仍交给宿主媒体栈，不能只信扩展名。
function isAudio(name: string, data: Buffer): boolean {
  if (data.length < 12) return false;
  switch (extname(name).toLowerCase()) {
    case ".wav": {
      if (data.toString("ascii", 0, 4) !== "RIFF" || data.toString("ascii", 8, 12) !== "WAVE") return false;
      const end = data.readUInt32LE(4) + 8;
      if (end > data.length) return false;
      let fmt = false;
      for (let i = 12; i + 8 <= end; ) {
        const size = data.readUInt32LE(i + 4);
        if (size + i + 8 > end) return false;
        const type = data.toString("ascii", i, i + 4);
        if (type === "fmt " && size >= 16) fmt = data.readUInt16LE(i + 10) > 0 && data.readUInt32LE(i + 12) > 0;
        if (type === "data" && size > 0 && fmt) return true;
        i += 8 + size + (size & 1);
      }
      return false;
    }
    case ".ogg": {
      if (data.length < 36 || data.toString("ascii", 0, 4) !== "OggS" || data[4] !== 0) return false;
      const count = data.readUInt8(26);
      const first = 27 + count;
      if (!count || first + data.readUInt8(27) > data.length) return false;
      return data.toString("ascii", first, first + 8) === "OpusHead" ||
        data.toString("ascii", first, first + 7) === "\x01vorbis";
    }
    case ".mp3": {
      let offset = 0;
      if (data.toString("ascii", 0, 3) === "ID3") {
        // ID3v2 长度字段每字节只用低七位，不能把标签本身当成音频。
        for (let i = 6; i < 10; i++) {
          const b = data.readUInt8(i);
          if (b > 127) return false;
          offset = offset * 128 + b;
        }
        offset += 10 + ((data.readUInt8(5) & 16) ? 10 : 0);
      }
      if (offset + 4 >= data.length) return false;
      const h = data.readUInt32BE(offset);
      return h >>> 21 === 0x7ff && ((h >>> 19) & 3) !== 1 && ((h >>> 17) & 3) === 1 &&
        ((h >>> 12) & 15) !== 15 && ((h >>> 10) & 3) !== 3;
    }
    default: return false;
  }
}

/** 主、备用编码共用 8 MiB 子预算，文件已计入整包预算。 */
export function validatePackMedia(manifest: UiPackManifest, file: (name: string) => Buffer | undefined): void {
  if (manifest.schema_version !== 2) return;
  const { audio, boot } = manifest;
  let total = 0;
  for (const name of new Set([...Object.values(audio?.assets ?? {}), ...Object.values(audio?.fallbacks ?? {})])) {
    const bytes = file(name);
    if (!bytes) reject(name, "找不到音效文件", "Sound file not found");
    total += bytes.length;
    if (bytes.length > UI_PACK_AUDIO_LIMITS.perFile || total > UI_PACK_AUDIO_LIMITS.total) {
      reject(name, "音效超过单文件 2 MiB 或合计 8 MiB 上限", "Sounds exceed 2 MiB per file or 8 MiB in total");
    }
    if (!isAudio(name, bytes)) reject(name, "音频格式与文件扩展名不符", "Audio format doesn't match its extension");
  }
  if (boot?.asset) {
    const bytes = file(boot.asset);
    if (!bytes || bytes.length < 12 || (boot.asset.toLowerCase().endsWith(".mp4")
      ? bytes.toString("ascii", 4, 8) !== "ftyp" : bytes.readUInt32BE(0) !== 0x1a45dfa3)) {
      reject(boot.asset, "启动视频不存在或格式有误", "Missing or invalid startup video");
    }
  }
  if (boot?.poster && !file(boot.poster)?.length) reject(boot.poster, "找不到启动封面", "Startup poster not found");
}
