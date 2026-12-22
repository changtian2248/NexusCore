#!/usr/bin/env node
// 从官方视频 11.60 秒的定版帧提取 N。也可以不传视频，直接用已提取的透明母版重生各尺寸。
// Node + FFmpeg。独立的开发者工具，构建和安装离线使用已提交的结果。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const root = fileURLToPath(new URL("../../", import.meta.url));
const icons = path.join(root,"apps/desktop/src-tauri/icons");
const web = path.join(root,"apps/desktop/renderer/src/assets");
const installer = path.join(root,"packaging/windows/assets");
const mark = path.join(icons,"nexus-n.png");
const ff = (args, input) => execFileSync("ffmpeg", ["-v","error","-nostdin","-y", ...args], { input, maxBuffer: 8 * 1024 * 1024 });
const raw = edge => ["-f","rawvideo","-pix_fmt","rgba","-s",edge+"x"+edge,"-i","pipe:0"];
const png = ["-frames:v","1","-c:v","png","-f","image2pipe","pipe:1"];
const clip = n => Math.max(0, Math.min(1, n));

fs.mkdirSync(web, { recursive:true });
if (process.argv[2]) {
  const rgb = ff(["-ss","11.6","-i",process.argv[2],"-vf","crop=128:128:548:476,scale=in_color_matrix=bt709,format=rgb24",
    "-frames:v","1","-f","rawvideo","pipe:1"]);
  if (rgb.length !== 128*128*3) throw new Error("Unexpected frame dimensions");
  // 4:2:0 色度边缘有约 1px 色溢。取样原帧内侧的白、橙两种实色，
  // 以实测边缘（128px 裁框坐标）做 4×4 子像素覆盖，避免 512px 图标放大锯齿。
  const sample = (x, y) => {
    const i = 3*(y*128+x);
    return [...rgb.subarray(i,i+3)];
  };
  const white = sample(32, 64);
  const orange = sample(64, 64);
  if (white.some(c=>c<230) || orange[0]<235 || orange[1]>125 || orange[2]>65) {
    throw new Error("Expected the orange and white N at 11.60s");
  }
  const size = 512;
  const out = Buffer.alloc(size*size*4);
  for (let p=0; p<size*size; p++) {
    let count=0, band=0;
    for (let dy=0;dy<4;dy++) for (let dx=0;dx<4;dx++) {
      const x=(p%size+(dx+.5)/4)/4, y=(Math.floor(p/size)+(dy+.5)/4)/4;
      if (y<26.25 || y>101.75) continue;
      const k = (y-26.25)/75.5;
      const start = 40.5 + 23*k;
      const end = 64.1 + 23*k;
      const middle = x>=start && x<end;
      const left = x>=Math.max(27.1-14.6*k,40.5-106*k) && x<=53.3-14.6*k;
      const right = x>=89.2-14.6*k && x<=Math.min(115.4-14.6*k,87.1+106*(1-k));
      if (left || middle || right) count++;
      if (middle) band++;
    }
    const mix = band/Math.max(1,count);
    for (let c=0; c<3; c++) out[p*4+c] = Math.round(white[c] + mix*(orange[c] - white[c]));
    out[p*4+3] = Math.round(255*count/16);
  }
  fs.writeFileSync(mark,ff([...raw(size), ...png],out));
}

// 透明圆角，深色底托住白色两翼，在白桌面和小尺寸标签页上依然清晰。
const edge = 512;
const surface = ff(["-i", mark,"-vf", "scale=512:512:flags=lanczos,format=rgba","-f","rawvideo","pipe:1"]);
if (surface.length !== edge*edge*4) throw new Error("Missing mark");
for (let p=0; p<edge*edge; p++) {
  const x = Math.abs(p%edge + .5 - edge/2);
  const y = Math.abs(Math.floor(p/edge) + .5 - edge/2);
  const distance = Math.hypot(Math.max(0, x - 142), Math.max(0, y - 142));
  const a = surface[p*4+3] / 255;
  for (let c=0;c<3;c++) surface[p*4+c] = Math.round(a*surface[p*4+c] + (1-a)*[10,11,13][c]);
  surface[p*4+3] = Math.round(255*clip(114.5-distance));
}
const iconsBySize = new Map();
for (const size of [16,20,24,32,40,48,64,128,256,512]) {
  const result = ff([...raw(edge),"-vf",`scale=${size}:${size}:flags=lanczos,format=rgba`,...png],surface);
  iconsBySize.set(size,result);
  if ([32,64,128,256].includes(size)) fs.writeFileSync(path.join(icons,`${size}x${size}.png`), result);
}
fs.writeFileSync(path.join(icons,"icon.png"),iconsBySize.get(512));
fs.writeFileSync(path.join(web,"nexus.png"),iconsBySize.get(128));

const entries = [...iconsBySize].filter(([n])=>n<=256);
const header = Buffer.alloc(6+16*entries.length);
header.writeUInt16LE(1,2);
header.writeUInt16LE(entries.length,4);
let offset=header.length;
entries.forEach(([n, data],i) => {
  const p=6+16*i;
  header[p]=header[p+1]=n%256;
  header.writeUInt16LE(1,p+4);
  header.writeUInt16LE(32,p+6);
  header.writeUInt32LE(data.length,p+8);
  header.writeUInt32LE(offset,p+12);
  offset+=data.length;
});
const ico = Buffer.concat([header,...entries.map(([,buf])=>buf)]);
fs.writeFileSync(path.join(icons,"icon.ico"), ico);
fs.writeFileSync(path.join(installer,"installer.ico"), ico);
console.log("PNG 32/64/128/256/512 + desktop/installer ICO", entries.map(([n])=>n).join("/"));
