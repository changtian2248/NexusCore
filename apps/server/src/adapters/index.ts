import { homedir } from "node:os";
import { join } from "node:path";
import { AntigravityAdapter } from "./antigravity.js";
import { CcHahaAdapter } from "./cc-haha.js";
import { ClaudeCodeAdapter } from "./claude-code.js";
import { CodexAdapter } from "./codex.js";
import { DshAdapter } from "./dsh.js";
import { HermesAdapter } from "./hermes.js";
import { McodeAdapter } from "./mcode.js";
import { MockAdapter } from "./mock.js";
import type { HarnessAdapter } from "@nexuscore/contracts";

/** 默认适配器。真实进程只在用户发消息时才会被拉起。 */
export function defaultAdapters(dataDir?: string): HarnessAdapter[] {
  const dir = dataDir ?? process.env["NEXUSCORE_DATA_DIR"] ?? join(homedir(), ".nexuscore");
  return [
    new MockAdapter(),
    new CcHahaAdapter({
      dataDir: dir,
      // D-042：受管配置/数据目录，session/历史/视图/缓存/设置都不写 ~/.claude。
      isolatedConfigDir: join(dir, "harness", "cc-haha", "home"),
    }),
    new DshAdapter({ dataDir: dir }),
    new McodeAdapter({
      dataDir: dir,
      // D-042：受管 MINIMAX_DATA_DIR，登录态/会话数据不写 ~/.minimax。
      isolatedDataDir: join(dir, "harness", "mcode", "home"),
    }),
    new AntigravityAdapter({ dataDir: dir }),
    new ClaudeCodeAdapter({
      dataDir: dir,
      // D-042：受管 CLAUDE_CONFIG_DIR，凭据与会话不写 ~/.claude。
      isolatedConfigDir: join(dir, "harness", "claude-code", "home"),
    }),
    new CodexAdapter({
      dataDir: dir,
      // D-042：受管 CODEX_HOME，threads/sessions/历史都不写 ~/.codex。
      isolatedHome: join(dir, "harness", "codex", "home"),
    }),
    new HermesAdapter({ dataDir: dir }),
  ];
}
