import { createApp } from "./app.js";

// 启动失败必须非 0 退出（绑非回环地址被拒、数据目录锁着之类），
// 所以兜底处理器等应用真起来之后才装。装早了会把启动拒绝吞成退出码 0。
const app = await createApp();
process.stdout.write(`nexuscore server listening on ${app.server.url}\n`);

// A9 / ARC-09：运行期一个子进程 ENOENT、一条管道断裂，不许带走整个
// runtime。记到 stderr 继续跑；轮次自身的失败由轮次路径收口，
// 这里只兜漏网的。
process.on("uncaughtException", (error) => {
  process.stderr.write(`[nexuscore] uncaughtException: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
});
process.on("unhandledRejection", (reason) => {
  process.stderr.write(`[nexuscore] unhandledRejection: ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}\n`);
});

let closing = false;
const shutdown = (): void => {
  if (closing) return;
  closing = true;
  const forceExit = setTimeout(() => {
    process.stderr.write("[nexuscore] shutdown timed out, forcing exit\n");
    process.exit(1);
  }, 10_000);
  forceExit.unref();
  void app.close().then(
    () => {
      clearTimeout(forceExit);
      process.exit(0);
    },
    (error) => {
      clearTimeout(forceExit);
      process.stderr.write(
        `[nexuscore] shutdown failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`,
      );
      process.exit(1);
    },
  );
};
app.desktop.setQuitHandler(shutdown);
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
