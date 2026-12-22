/**
 * A8 受控 CLI 桥：没有 MCP 的家走这条，同一服务、同一身份、同一审计。
 *
 * 用法（适配器在模板里把命令写给模型）：
 *   node cli.js list
 *   node cli.js call nexus_memory.search '{"scope_id":"...","query":"..."}'
 *   echo '{...}' | node cli.js call nexus_memory.upsert -
 *
 * capability 还是只从 0600 桥配置里读，不进 argv。参数可以走 stdin，
 * 长记忆正文不用挤命令行。退出码分语义：0 成功、2 用法错误、
 * 3 被拒（没授权/预算）、4 工具错误、5 桥不可达。
 */
import { readFileSync } from "node:fs";

interface BridgeConfig {
  endpoint: string;
  capability: string;
}

function fail(code: number, message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

const configPath = process.env["NEXUSCORE_TOOL_BRIDGE_CONFIG"];
if (configPath === undefined || configPath === "") {
  fail(2, "缺 NEXUSCORE_TOOL_BRIDGE_CONFIG：这个 CLI 只能在本轮工具桥的环境里用");
}
let config: BridgeConfig;
try {
  const parsed = JSON.parse(readFileSync(configPath, "utf8")) as Partial<BridgeConfig>;
  if (typeof parsed.endpoint !== "string" || typeof parsed.capability !== "string") throw new Error("不完整");
  config = { endpoint: parsed.endpoint, capability: parsed.capability };
} catch {
  fail(5, "桥配置文件读不了：轮次可能已经结束了");
}

async function request(method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown }> {
  let response: Response;
  try {
    response = await fetch(`${config.endpoint}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${config.capability}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    fail(5, "NexusCore 工具桥不可达：轮次可能已经结束，或服务端不在了");
  }
  let text: string;
  try {
    text = await response.text();
  } catch {
    fail(5, "NexusCore 工具桥响应中断");
  }
  let json: unknown = {};
  if (text !== "") {
    try {
      json = JSON.parse(text) as unknown;
    } catch {
      fail(4, `NexusCore 工具桥返回了非 JSON 响应（HTTP ${response.status}）`);
    }
  }
  return { status: response.status, json };
}

const [command, name, argsRaw] = process.argv.slice(2);

if (command === "list") {
  const { status, json } = await request("GET", "/tools");
  if (status !== 200) fail(status === 401 ? 3 : 4, JSON.stringify(json));
  process.stdout.write(`${JSON.stringify(json, null, 2)}\n`);
} else if (command === "call" && name !== undefined) {
  let text = argsRaw ?? "{}";
  if (text === "-") {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    text = Buffer.concat(chunks).toString("utf8").trim() || "{}";
  }
  let args: unknown;
  try {
    args = JSON.parse(text) as unknown;
  } catch {
    fail(2, "参数不是合法 JSON");
  }
  const { status, json } = await request("POST", "/tools/call", { name, arguments: args });
  if (status === 200) {
    if (json === null || typeof json !== "object" || !Object.hasOwn(json, "result")) {
      fail(4, "NexusCore 工具桥响应缺少 result 字段");
    }
    process.stdout.write(`${JSON.stringify((json as { result: unknown }).result, null, 2)}\n`);
  } else {
    fail(status === 401 || status === 403 || status === 409 ? 3 : 4, JSON.stringify(json, null, 2));
  }
} else {
  fail(2, "用法：cli list | cli call <工具名> <JSON参数|-表示stdin>");
}
