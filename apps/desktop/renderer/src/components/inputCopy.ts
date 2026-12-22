import { localized } from "../i18n/locale.js";
export const inputCopy = localized("stage7.input", {
  attach: "附件", attachTitle: "添加图片或文本文件（也可以直接拖进来、粘贴截图）",
  queueSend: "排队发送", queued: "已排队，轮次结束按序自动发",
  queueTitle: "发送队列", queueEmpty: "", remove: "删掉这条", drain: "现在续发",
  draftRestored: "草稿已从服务端恢复", dropHere: "松手就加成附件",
  textInline: "文本内联", image: "图片", failed: "发送失败，停在队列里等你", held: "恢复后暂停，点续发才发",
  noImages: "这家现在传不了图，只能加文本文件",
} as const, {
  attach: "Attach", attachTitle: "Add an image or text file (dragging and pasting screenshots work too)",
  queueSend: "Queue it", queued: "Queued; it goes out in order when the turn ends",
  queueTitle: "Send queue", queueEmpty: "", remove: "Remove this one", drain: "Send on now",
  draftRestored: "Draft restored from the server", dropHere: "Drop to attach",
  textInline: "text, inlined", image: "image", failed: "Failed to send; it's waiting in the queue", held: "Held after a restore; continue sends it",
  noImages: "This executor can't take images yet; text files only",
});
