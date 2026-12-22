/**
 * D3 Claude 族的图片投递。2026-12-21 探针实测：Claude Code 官方
 * 二进制和 cc-haha 官方 sidecar 都收 `--input-format stream-json`，
 * stdin 里一条 user 消息带 image 块，本地桩在供应商请求里抓到了
 * 完整的 base64 图片块（docs/evidence/stage7-attachments/）。
 * 没附件时两家照旧走纯文本 stdin，行为逐字节不变。
 */
import { readFileSync } from "node:fs";
import type { AdapterRunInput } from "@nexuscore/contracts";

export function hasNativeImages(input: AdapterRunInput): boolean {
  return (input.attachments?.length ?? 0) > 0;
}

/** 一条 stream-json user 消息：图片块在前，文本在后。 */
export function streamJsonUserMessage(input: AdapterRunInput, promptText: string): string {
  const content: unknown[] = (input.attachments ?? []).map((a) => ({
    type: "image",
    source: {
      type: "base64",
      media_type: a.media_type,
      data: readFileSync(a.managed_path).toString("base64"),
    },
  }));
  content.push({ type: "text", text: promptText });
  return `${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`;
}
