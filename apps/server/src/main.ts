import { createApp } from "./app.js";

const app = await createApp();
process.stdout.write(`nexuscore server listening on ${app.server.url}\n`);

let closing = false;
const shutdown = (): void => {
  if (closing) return;
  closing = true;
  void app.close().then(() => process.exit(0));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
