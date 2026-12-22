/**
 * D3 输入三件套的附件层（第七阶段线一）。
 *
 * 能力声明全部来自 2026-12-21 的探针，不是猜的
 * （docs/evidence/stage7-attachments/）：
 * - MiniMax-M3.1-Flash 本身认图，Anthropic 和 OpenAI 两种兼容协议
 *   都真答对了探针图里的数字和颜色。
 * - Claude Code / cc-haha：`--input-format stream-json` 的图片块真
 *   到了供应商请求里（本地桩抓到完整 base64 图片块）。
 * - mcode：exec 有原生 `--file <path>`（help 实测，可重复）。
 * - DSH：headless 没有任何附件旗，但它自带 read_image 工具，真跑
 *   一轮把工作区里的探针图读对了。
 * - Hermes：gateway 的 prompt.submit 只有文本（chat 的 --image 是
 *   另一条一次性路径，适配器不用它），但 vision_analyze 工具真跑
 *   一轮也读对了工作区里的图。
 * - Codex / Antigravity：没登录、没探，图片发送前就拦，不假装能传。
 *
 * 文本附件五家统一内联进 prompt——文本就是文本，内联是最诚实也最
 * 可靠的投递，界面上标「文本内联」，不冒充原生附件。其余二进制
 * （zip、exe 之类）直接拒收并说清，不收下来再悄悄丢掉。
 */
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, extname, join, resolve, sep } from "node:path";
import { ERROR_CODES, loc, type AttachmentView } from "@nexuscore/contracts";
import { scanPromptSecrets } from "../adapters/common/secret-scan.js";
import type { SessionRow, Store } from "../db.js";
import { HttpError } from "../errors.js";
import { localized } from "../locale.js";

export const ATTACHMENT_LIMITS = {
  max_files_per_message: 10,
  max_image_bytes: 10 * 1024 * 1024,
  max_text_bytes: 256 * 1024,
  max_total_bytes: 25 * 1024 * 1024,
} as const;

export type ImageDelivery = "stream_json_image" | "native_file_flag" | "workspace_tool_read" | "simulated" | "unsupported";

export interface AttachmentCapability {
  harness: string;
  images: ImageDelivery;
  /** 界面直接显示的一句话。做不到就说做不到，别画点了没用的按钮。 */
  note: string;
  text: "inline";
  steer: false;
  steer_note: string;
  evidence: string;
}

export function attachmentCapability(harness: string): AttachmentCapability {
  const steer_note = localized(loc(
    "这家在 NexusCore 的运行方式里没有中途插话（steer）通道：运行中发的消息进队列，轮次结束按序自动发",
    "This executor has no mid-turn steering channel in how NexusCore runs it: messages sent while it runs join a queue and go out in order when the turn ends",
  ));
  const base = { harness, text: "inline" as const, steer: false as const, steer_note, evidence: "docs/evidence/stage7-attachments/" };
  switch (harness) {
    case "claude-code":
    case "cc-haha":
      return { ...base, images: "stream_json_image", note: localized(loc(
        "图片走原生 stream-json 图片块，模型直接看到图（探针实测）",
        "Images go as native stream-json image blocks, so the model sees the picture directly (probe-verified)",
      )) };
    case "mcode":
      return { ...base, images: "native_file_flag", note: localized(loc(
        "图片走 mcode 自己的 --file 附件旗（探针实测）",
        "Images go through mcode's own --file attachment flag (probe-verified)",
      )) };
    case "dsh":
      return { ...base, images: "workspace_tool_read", note: localized(loc(
        "DSH 没有附件入口：NexusCore 把图放进工作区的 .nexuscore/attachments/，让它用自带的 read_image 工具打开（真跑读对过）。没有工作区就发不了图",
        "DSH has no attachment entry point: NexusCore places the image under .nexuscore/attachments/ in the workspace and has it open the file with its own read_image tool (verified in a real run). No workspace, no images",
      )) };
    case "hermes":
      return { ...base, images: "workspace_tool_read", note: localized(loc(
        "Hermes 的 gateway 只收文本：NexusCore 把图放进工作区的 .nexuscore/attachments/，让它用 vision_analyze 工具看（真跑读对过）。没有工作区就发不了图",
        "Hermes' gateway only takes text: NexusCore places the image under .nexuscore/attachments/ in the workspace and has it use vision_analyze (verified in a real run). No workspace, no images",
      )) };
    case "mock":
      return { ...base, images: "simulated", note: localized(loc(
        "模拟执行器：附件真落盘、真进轮次记录，但没有模型看过它",
        "Simulated executor: attachments really land on disk and in the turn record, but no model looked at them",
      )) };
    default:
      return { ...base, images: "unsupported", note: localized(loc(
        "这家的图片路径还没探过（等登录），图片会在发送前被拦下；文本文件照常内联",
        "This executor's image path hasn't been probed yet (it waits on a sign-in), so images stop before sending; text files still inline as usual",
      )) };
  }
}

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".webp": "image/webp", ".gif": "image/gif",
};

/** 按内容认图片，不认扩展名——把 exe 改名 png 不该混进来。 */
function sniffImage(buf: Buffer): string | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 6 && buf.toString("latin1", 0, 4) === "GIF8") return "image/gif";
  if (buf.length >= 12 && buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

export interface AttachmentRow {
  id: string; session_id: string; name: string; media_type: string; kind: "image" | "text";
  size_bytes: number; sha256: string; stored_rel: string; turn_id: string | null; created_at: string;
}

export function attachmentView(row: AttachmentRow): AttachmentView {
  return {
    id: row.id, session_id: row.session_id, name: row.name, media_type: row.media_type,
    kind: row.kind, size_bytes: row.size_bytes, sha256: row.sha256,
    created_at: row.created_at, turn_id: row.turn_id,
  };
}

function safeName(raw: string): string {
  const name = basename(raw.replaceAll("\\", "/")).replace(/[^\w.()\- \u4e00-\u9fff]/g, "_").slice(0, 120);
  return name && name !== "." && name !== ".." ? name : "attachment";
}

export function storeAttachment(
  store: Store, sessionId: string, rawName: string, data: Buffer,
): AttachmentRow {
  const name = safeName(rawName || "attachment");
  if (data.length === 0) {
    throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST,
      loc("附件是空的", "That attachment is empty"), loc("换一个有内容的文件", "Pick a file with something in it"));
  }
  const imageType = sniffImage(data);
  let kind: "image" | "text";
  let mediaType: string;
  if (imageType) {
    kind = "image"; mediaType = imageType;
    if (data.length > ATTACHMENT_LIMITS.max_image_bytes) {
      throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc(`图片太大了（${Math.round(data.length / 1024 / 1024)}MB，上限 10MB）`, `That image is too big (${Math.round(data.length / 1024 / 1024)}MB, limit 10MB)`),
        loc("缩一下再发；上游模型对图片本来就有大小上限", "Shrink it first; upstream models cap image size anyway"));
    }
  } else if (!data.includes(0)) {
    kind = "text"; mediaType = "text/plain";
    if (data.length > ATTACHMENT_LIMITS.max_text_bytes) {
      throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc(`文本附件太大了（${Math.round(data.length / 1024)}KB，上限 256KB）`, `That text attachment is too big (${Math.round(data.length / 1024)}KB, limit 256KB)`),
        loc("大文件放进工作区让模型自己读，比整份塞进 prompt 划算", "Put big files in the workspace and let the model read them; stuffing the whole thing into the prompt costs more"));
    }
    // 不是合法 UTF-8 的不收：内联进去只会变成乱码，还骗用户说发了。
    try { new TextDecoder("utf-8", { fatal: true }).decode(data); } catch {
      throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("这个文件既不是认得出的图片，也不是 UTF-8 文本", "That file is neither a recognized image nor UTF-8 text"),
        loc("支持 PNG/JPEG/WebP/GIF 和文本文件；其余格式放进工作区让模型用工具处理", "PNG/JPEG/WebP/GIF and text files work; for other formats, put the file in the workspace and let the model use its tools"));
    }
  } else {
    throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST,
      loc("这个二进制格式 NexusCore 还不会投递", "NexusCore can't deliver that binary format yet"),
      loc("支持 PNG/JPEG/WebP/GIF 和文本文件；zip、exe 这类放进工作区让模型用工具处理，收下来再悄悄丢掉是最糟的", "PNG/JPEG/WebP/GIF and text files work. Put zips and executables in the workspace for the model's tools; accepting them here and quietly dropping them would be worse"));
  }
  const safeSessionId = sessionId.replace(/[^A-Za-z0-9._-]/g, "");
  if (!safeSessionId || safeSessionId !== sessionId || sessionId === "." || sessionId === "..") {
    throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc("会话 ID 不合法", "Invalid session ID"), null);
  }
  const id = randomUUID();
  const IMAGE_EXT_FOR_MIME: Record<string, string> = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/gif": ".gif",
    "image/webp": ".webp",
  };
  const ext = kind === "image" ? (IMAGE_EXT_FOR_MIME[mediaType] ?? ".png") : (extname(name) || ".txt");
  const sessionDir = resolve(join(store.dataDir, "attachments", safeSessionId));
  if (!sessionDir.startsWith(resolve(store.dataDir) + sep)) {
    throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc("附件存储路径越界", "Attachment path escapes dataDir"), null);
  }
  const rel = join("attachments", safeSessionId, `${id}${ext}`);
  const full = join(store.dataDir, rel);
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(full, data);
  const row: AttachmentRow = {
    id, session_id: sessionId, name, media_type: mediaType, kind,
    size_bytes: data.length, sha256: createHash("sha256").update(data).digest("hex"),
    stored_rel: rel, turn_id: null, created_at: new Date().toISOString(),
  };
  store.db.prepare(
    "INSERT INTO attachments (id,session_id,name,media_type,kind,size_bytes,sha256,stored_rel,turn_id,created_at) VALUES (?,?,?,?,?,?,?,?,NULL,?)",
  ).run(row.id, row.session_id, row.name, row.media_type, row.kind, row.size_bytes, row.sha256, row.stored_rel, row.created_at);
  return row;
}

export function getAttachments(store: Store, sessionId: string, ids: readonly string[]): AttachmentRow[] {
  if (ids.length > ATTACHMENT_LIMITS.max_files_per_message) {
    throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST,
      loc(`一条消息最多 ${ATTACHMENT_LIMITS.max_files_per_message} 个附件`, `A message takes at most ${ATTACHMENT_LIMITS.max_files_per_message} attachments`), null);
  }
  const uniqueIds = [...new Set(ids)];
  const rows: AttachmentRow[] = [];
  let total = 0;
  for (const id of uniqueIds) {
    const row = store.db.prepare("SELECT * FROM attachments WHERE id = ? AND session_id = ?").get(id, sessionId) as AttachmentRow | undefined;
    if (!row) {
      throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("附件不存在，或者不是这个会话的", "That attachment doesn't exist, or it belongs to another session"),
        loc("附件按会话隔离；重新上传到这个会话再发", "Attachments stay isolated per session; upload it to this session and send again"),
        { attachment_id: id });
    }
    total += row.size_bytes;
    rows.push(row);
  }
  if (total > ATTACHMENT_LIMITS.max_total_bytes) {
    throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST,
      loc("这条消息的附件总大小超过 25MB", "This message's attachments add up to more than 25MB"),
      loc("分开发，或者先缩小图片", "Split them across messages, or shrink the images first"));
  }
  return rows;
}

/**
 * 发送前校验：不支持图片的家当场拦（不许发出去才报错，更不许悄悄
 * 丢掉附件只发文本）；文本附件里的疑似秘密按 C5 同一套规则拦。
 */
export function assertAttachmentsSendable(
  store: Store, session: SessionRow, rows: AttachmentRow[], allowedFingerprints: readonly string[] = [],
): void {
  const cap = attachmentCapability(session.harness);
  const images = rows.filter((r) => r.kind === "image");
  if (images.length > 0 && cap.images === "unsupported") {
    throw new HttpError(ERROR_CODES.HARNESS_NOT_SUPPORTED,
      loc(`${session.harness} 的图片路径还没探过，这 ${images.length} 张图发不出去`, `${session.harness}'s image path hasn't been probed, so these ${images.length} image(s) can't go out`),
      cap.note, { harness: session.harness, images: images.map((i) => i.name) });
  }
  if (images.length > 0 && cap.images === "workspace_tool_read" && !session.workspace_path) {
    throw new HttpError(ERROR_CODES.HARNESS_NOT_SUPPORTED,
      loc("这个会话没有工作区，图没地方放", "This session has no workspace, so there's nowhere to put the image"),
      cap.note, { harness: session.harness });
  }
  const remembered = new Set(
    (store.db.prepare("SELECT fingerprint FROM secret_scan_allowlist").all() as unknown as { fingerprint: string }[]).map((r) => r.fingerprint),
  );
  const allowed = new Set([...remembered, ...allowedFingerprints]);
  for (const row of rows.filter((r) => r.kind === "text")) {
    const findings = scanPromptSecrets(readFileSync(join(store.dataDir, row.stored_rel), "utf8"))
      .filter((f) => !allowed.has(f.fingerprint));
    if (findings.length > 0) {
      throw new HttpError(ERROR_CODES.RUNTIME_SECRET_SCAN_BLOCKED,
        loc(`附件「${row.name}」里有疑似秘密（${[...new Set(findings.map((f) => f.kind))].join("、")}），先拦下来问你`,
            `The attachment “${row.name}” contains something that looks like a secret (${[...new Set(findings.map((f) => f.kind))].join(", ")}), so it's paused for your call`),
        loc("确实要发就确认放行；是误传的 .env 之类就删掉附件再发", "Confirm the release if you really mean to send it; if it was a stray .env, delete the attachment instead"),
        { findings, attachment_id: row.id });
    }
  }
}

export interface PreparedAttachments {
  /** 拼到 prompt 后面的部分（文本内联 + 工具读图的路径说明）。 */
  promptSuffix: string;
  /** 原生投递的图片（Claude/cc-haha/mcode）。 */
  native: { id: string; name: string; media_type: string; managed_path: string; sha256: string }[];
  deliveries: { attachment_id: string; delivery: string }[];
  views: AttachmentView[];
}

/** 轮次真开跑时备附件。工具读图的家在这里把副本放进工作区。 */
export function prepareAttachments(store: Store, session: SessionRow, rows: AttachmentRow[]): PreparedAttachments {
  const cap = attachmentCapability(session.harness);
  const parts: string[] = [];
  const native: PreparedAttachments["native"] = [];
  const deliveries: PreparedAttachments["deliveries"] = [];
  for (const row of rows) {
    const full = join(store.dataDir, row.stored_rel);
    if (row.kind === "text") {
      const text = readFileSync(full, "utf8");
      parts.push(
        `--- 附件（文本内联）：${row.name}（${row.size_bytes} 字节，sha256 ${row.sha256.slice(0, 12)}…）---\n${text}\n--- 附件 ${row.name} 结束 ---`,
      );
      deliveries.push({ attachment_id: row.id, delivery: "inline_text" });
      continue;
    }
    if (cap.images === "stream_json_image" || cap.images === "native_file_flag" || cap.images === "simulated") {
      native.push({ id: row.id, name: row.name, media_type: row.media_type, managed_path: full, sha256: row.sha256 });
      deliveries.push({ attachment_id: row.id, delivery: cap.images });
      continue;
    }
    if (cap.images === "unsupported") {
      throw new HttpError(ERROR_CODES.HARNESS_NOT_SUPPORTED,
        loc(`${session.harness} 不支持图片附件`, `${session.harness} does not support image attachments`),
        cap.note, { harness: session.harness });
    }
    if (!session.workspace_path) {
      throw new HttpError(ERROR_CODES.HARNESS_NOT_SUPPORTED,
        loc("这个会话没有工作区，图没地方放", "This session has no workspace, so there's nowhere to put the image"),
        cap.note, { harness: session.harness });
    }
    // workspace_tool_read：副本进工作区，prompt 里写清用读图工具打开。
    const ws = session.workspace_path;
    const dir = join(ws, ".nexuscore", "attachments");
    mkdirSync(dir, { recursive: true });
    const staged = join(dir, `${row.id.slice(0, 8)}-${row.name}`);
    copyFileSync(full, staged);
    parts.push(
      `--- 附件（图片）：${row.name} 已经放在工作区的 .nexuscore/attachments/${basename(staged)}。` +
      `请用你的读图/视觉工具打开它再回答（不要用 shell 的 OCR 或图片处理命令猜内容）。这张图是用户这条消息的一部分。---`,
    );
    deliveries.push({ attachment_id: row.id, delivery: "workspace_tool_read" });
  }
  return {
    promptSuffix: parts.length ? `\n\n${parts.join("\n\n")}` : "",
    native, deliveries, views: rows.map(attachmentView),
  };
}

export function deleteAttachmentFiles(store: Store, sessionId: string): void {
  const dir = resolve(join(store.dataDir, "attachments", sessionId));
  if (dir.startsWith(resolve(store.dataDir) + sep)) rmSync(dir, { recursive: true, force: true });
  const diffs = resolve(join(store.dataDir, "artifacts", sessionId));
  if (diffs.startsWith(resolve(store.dataDir) + sep)) rmSync(diffs, { recursive: true, force: true });
}

/* ------------------------------------------------------------------ 队列 */

export interface QueueRow {
  id: string; session_id: string; text: string; attachment_ids_json: string;
  position: number; status: string; last_error: string | null; created_at: string; updated_at: string;
}

export function queueView(row: QueueRow): Record<string, unknown> {
  return { id: row.id, session_id: row.session_id, text: row.text,
    attachment_ids: JSON.parse(row.attachment_ids_json) as string[],
    position: row.position, status: row.status, last_error: row.last_error,
    created_at: row.created_at, updated_at: row.updated_at };
}

export function listQueue(store: Store, sessionId: string): QueueRow[] {
  return store.db.prepare(
    "SELECT * FROM session_queue WHERE session_id = ? ORDER BY position ASC, created_at ASC",
  ).all(sessionId) as unknown as QueueRow[];
}

export function enqueue(store: Store, sessionId: string, text: string, attachmentIds: readonly string[]): QueueRow {
  const now = new Date().toISOString();
  const pos = (store.db.prepare("SELECT COALESCE(MAX(position),0)+1 AS p FROM session_queue WHERE session_id = ?").get(sessionId) as { p: number }).p;
  const row: QueueRow = { id: randomUUID(), session_id: sessionId, text,
    attachment_ids_json: JSON.stringify([...attachmentIds]), position: pos,
    status: "queued", last_error: null, created_at: now, updated_at: now };
  store.db.prepare(
    "INSERT INTO session_queue (id,session_id,text,attachment_ids_json,position,status,last_error,created_at,updated_at) VALUES (?,?,?,?,?,'queued',NULL,?,?)",
  ).run(row.id, row.session_id, row.text, row.attachment_ids_json, row.position, now, now);
  return row;
}

/** 调序：客户端给全序，服务端按它重排。少了或多了都拒，别猜。 */
export function reorderQueue(store: Store, sessionId: string, ids: string[]): QueueRow[] {
  const now = new Date().toISOString();
  return store.transaction(() => {
    const current = listQueue(store, sessionId);
    if (ids.length !== current.length || new Set(ids).size !== ids.length || ids.some((id) => !current.some((r) => r.id === id))) {
      throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("调序要给队列的全部条目，正好一遍", "Reordering needs every queue item, exactly once"),
        loc("先刷新队列再调；中间可能已经发出去一条了", "Refresh the queue first; an item may have just gone out"));
    }
    ids.forEach((id, i) => store.db.prepare("UPDATE session_queue SET position = ?, updated_at = ? WHERE id = ? AND session_id = ?").run(i + 1, now, id, sessionId));
    return listQueue(store, sessionId);
  });
}
