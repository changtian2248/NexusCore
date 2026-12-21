import {
  HARNESS_PROVIDER_SUPPORT,
  type ExecutorInstanceView,
  type ProviderView,
} from "@nexuscore/contracts";
import { ERROR_CODES } from "@nexuscore/contracts";
import { HttpError } from "../errors.js";
import { spliceYamlBlock, yamlKey, yamlProblems, yamlScalar, YamlShapeError } from "./yaml-lite.js";
import { loc } from "@nexuscore/contracts";
import { localized } from "../locale.js";

/**
 * 逐家原生形态生成（A4）。
 *
 * 做到的和没做到的分开说：
 *
 * - cc-haha / Claude Code：settings.json（模型 + Base URL），未知字段
 *   深合并保留，JSON 没有注释所以注释无从保起——带注释的 JSONC 会被
 *   明确拒绝，不会悄悄洗掉。凭据不进这个文件，走子进程 env，
 *   那条路 A2 用假 key 加本机 mock 验过形状。
 * - mcode：config.yaml，形状按真二进制自己写出的来——MiniMax 官方
 *   API Key 是 `minimax_api`，自定义供应商是 `custom_provider.<slug>`
 *   （A4 的 `provider.<slug>` 是猜的，真 mcode 根本不认，第六阶段纠正）。
 *   原生形态要求 apiKey 在文件里，所以持久文件里没有它，轮次运行期间
 *   才以 0600 物化、轮次结束 scrub（见 service 的运行准备）。
 * - Hermes：config.yaml 的 `providers.<id>` + `model`，凭据只写
 *   `key_env` 的变量名，明文在子进程 env 里，绝不进 argv 也不进文件。
 * - Codex / dsh / Antigravity：没有受管配置文件。DSH 的供应商是每轮
 *   现生成的 Cordis patch（适配器里），其余原因逐家写在
 *   HARNESS_PROVIDER_SUPPORT 里，核心就一句：写法没验过之前不生成一份
 *   看起来对、实际被忽略的配置。
 */

export interface NativeConfigFile {
  relative_path: string;
  format: "json" | "yaml";
  content: string;
  limitations: string[];
}

export interface NativeConfigResult {
  state: "ready" | "no_managed_config" | "blocked";
  reason: string | null;
  files: NativeConfigFile[];
}

/** NexusCore 管的 JSON 路径。生成前先删掉旧值，免得 Base URL 撤了文件里还留着。 */
const MANAGED_JSON_PATHS: readonly string[][] = [
  ["model"],
  ["env", "ANTHROPIC_BASE_URL"],
  ["env", "ANTHROPIC_MODEL"],
  ["nexuscore"],
];

function deletePath(record: Record<string, unknown>, path: string[]): void {
  if (path.length === 1) {
    delete record[path[0]!];
    return;
  }
  const next = record[path[0]!];
  if (next !== null && typeof next === "object" && !Array.isArray(next)) {
    deletePath(next as Record<string, unknown>, path.slice(1));
    if (Object.keys(next as Record<string, unknown>).length === 0) delete record[path[0]!];
  }
}

function deepMerge(
  target: Record<string, unknown>,
  managed: Record<string, unknown>,
): Record<string, unknown> {
  for (const [key, value] of Object.entries(managed)) {
    const existing = target[key];
    if (
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      existing !== null &&
      typeof existing === "object" &&
      !Array.isArray(existing)
    ) {
      deepMerge(existing as Record<string, unknown>, value as Record<string, unknown>);
    } else {
      target[key] = value;
    }
  }
  return target;
}

export function effectiveModel(
  instance: Pick<ExecutorInstanceView, "defaults">,
  provider: Pick<ProviderView, "default_model" | "models">,
): string | null {
  return (
    instance.defaults.model ??
    provider.default_model ??
    provider.models.find((model) => model.is_default === true)?.id ??
    null
  );
}

function anthropicSettings(
  instance: ExecutorInstanceView,
  provider: ProviderView,
  existing: string | null,
): NativeConfigFile {
  let base: Record<string, unknown> = {};
  if (existing !== null && existing.trim() !== "") {
    try {
      const parsed = JSON.parse(existing) as unknown;
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("not an object");
      }
      base = parsed as Record<string, unknown>;
    } catch {
      throw new HttpError(
        ERROR_CODES.CONFIG_INVALID,
        loc("受管 settings.json 不是合法 JSON", "The managed settings.json isn't valid JSON"),
        loc("带注释的 JSONC 这里不收——注释会被洗掉，所以干脆拒绝。请把注释挪走，或在漂移处理里选手动合并。", "JSONC with comments isn't accepted here — the comments would get washed away, so it's refused outright. Move the comments out, or pick manual merge in the drift handling."),
      );
    }
  }
  for (const path of MANAGED_JSON_PATHS) deletePath(base, [...path]);
  const model = effectiveModel(instance, provider);
  const managed: Record<string, unknown> = {};
  if (model !== null) managed["model"] = model;
  const env: Record<string, string> = {};
  if (provider.base_url !== null) env["ANTHROPIC_BASE_URL"] = provider.base_url;
  if (model !== null) env["ANTHROPIC_MODEL"] = model;
  if (Object.keys(env).length > 0) managed["env"] = env;
  // 标明这份文件归谁管、对应哪个实例。用户在终端里打开时一眼能看懂，
  // 也不会以为手改它能长期生效（漂移检测会拦下来问）。
  managed["nexuscore"] = {
    managed: true,
    instance_id: instance.id,
    provider_id: provider.id,
    note: "NexusCore 受管配置。手改会被漂移检测发现并请你三选一，不会静默覆盖。凭据不在这个文件里。",
  };
  return {
    relative_path: "settings.json",
    format: "json",
    content: `${JSON.stringify(deepMerge(base, managed), null, 2)}\n`,
    limitations: [
      localized(loc("JSON 没有注释，保注释无从谈起；带注释的 JSONC 会被拒绝而不是洗掉。", "JSON has no comments, so preserving them isn't on the table; JSONC with comments gets refused rather than washed clean.")),
      localized(loc("未知字段按深合并原样保留，NexusCore 管的那几个键以设置里的值为准。", "Unknown fields survive a deep merge untouched, and the keys NexusCore manages follow the values in Settings.")),
      localized(loc("凭据不写进这个文件，拉起子进程时经 env 注入。", "Credentials never go into this file; they go in through env when the child process starts.")),
    ],
  };
}

/** mcode 的供应商 slug。稳定的、能进 YAML 键名的。 */
export function mcodeProviderSlug(provider: Pick<ProviderView, "id" | "name">): string {
  const fromName = provider.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const tail = provider.id.replace(/[^A-Za-z0-9]/g, "").slice(-6).toLowerCase();
  return fromName === "" ? `nexuscore-${tail}` : `${fromName}-${tail}`;
}


/** DSH patch / Hermes providers.<id> 共用的稳定标识。 */
export function providerNativeId(provider: Pick<ProviderView, "id" | "name">): string {
  return `nexuscore-${mcodeProviderSlug(provider)}`;
}

/**
 * 这个供应商是不是 MiniMax 自己的端点。Base URL 没填时 mcode 本来就
 * 打官方，所以也算。判据只看主机名，不看用户起的名字——叫「MiniMax」
 * 的中转站还是中转站。
 */
export function isMinimaxEndpoint(provider: Pick<ProviderView, "base_url">): boolean {
  if (provider.base_url === null) return true;
  let host: string;
  try {
    host = new URL(provider.base_url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return /(^|\.)(minimaxi\.com|minimax\.io|minimax\.chat)$/.test(host);
}

/**
 * mcode 的模型引用。真二进制实测的两种：官方 API Key 走
 * `minimax/<model>`，自定义供应商走 `custom_provider:<slug>/<model>`。
 * 已经带这两种前缀的原样保留；模型 id 自己带斜杠的照样补前缀，
 * 因为前缀靠的是那两个固定标记，不靠「有没有斜杠」猜。
 */
export function mcodeModelRef(
  provider: Pick<ProviderView, "id" | "name" | "base_url">,
  model: string,
): string {
  if (model.startsWith("minimax/") || model.startsWith("custom_provider:")) return model;
  return isMinimaxEndpoint(provider)
    ? `minimax/${model}`
    : `custom_provider:${mcodeProviderSlug(provider)}/${model}`;
}

function finishYaml(text: string): string {
  const problems = yamlProblems(text);
  if (problems.length > 0) {
    throw new HttpError(
      ERROR_CODES.CONFIG_INVALID,
      loc("生成的 config.yaml 没过校验", "The generated config.yaml didn't pass validation"),
      problems.join("；"),
    );
  }
  return text;
}

function spliceOrRefuse(text: string, path: string[], lines: string[]): string {
  try {
    return spliceYamlBlock(text, path, lines);
  } catch (error) {
    if (error instanceof YamlShapeError) {
      throw new HttpError(ERROR_CODES.CONFIG_INVALID, loc("config.yaml 的写法受管配置下不了手", "The way config.yaml is written leaves managed configuration nowhere to start"), error.message);
    }
    throw error;
  }
}

function mcodeConfig(
  instance: ExecutorInstanceView,
  provider: ProviderView,
  existing: string | null,
  apiKey: string | null,
): NativeConfigFile {
  const slug = mcodeProviderSlug(provider);
  const model = effectiveModel(instance, provider);
  const minimax = isMinimaxEndpoint(provider);
  let text =
    existing ??
    "# NexusCore 受管配置（mcode）。手改会被漂移检测发现并请你三选一，不会静默覆盖。\n" +
      "# 凭据平时不在这个文件里，轮次运行期间才物化、用完 scrub。\n";
  if (minimax) {
    // 官方 API Key 的正路。真二进制实测：只有自定义供应商时 exec 直接
    // 退出码 3 要你先登录，`provider set-minimax-key` 写下的就是下面
    // 这两处，之后 exec 真通。持久生成（apiKey 为 null）不动 minimax_api，
    // 免得把用户自己已经写在那里的 Key 抹掉。
    if (apiKey !== null) {
      text = spliceOrRefuse(text, ["minimax_api"], [
        "minimax_api:",
        `  apiKey: ${JSON.stringify(apiKey)}`,
      ]);
    }
    text = spliceOrRefuse(text, ["minimaxModelSource"], ["minimaxModelSource: minimax_api_key"]);
  } else {
    const models = [...provider.models];
    if (model !== null && !models.some((m) => m.id === model)) {
      models.push({ id: model, label: model, source: "user_entered", context_tokens: null, max_output_tokens: null, multimodal: null, efforts: [] });
    }
    const lines: string[] = [
      `  ${yamlKey(slug)}:`,
      `    name: ${yamlScalar(provider.name)}`,
      "    kind: custom",
      "    enabled: true",
      `    api: ${provider.protocol === "anthropic_compat" ? "anthropic-messages" : "openai-completions"}`,
      "    options:",
    ];
    if (apiKey !== null) lines.push(`      apiKey: ${JSON.stringify(apiKey)}`);
    if (provider.base_url !== null) lines.push(`      baseURL: ${yamlScalar(provider.base_url)}`);
    lines.push("      authMode: api-key");
    if (models.length > 0) {
      lines.push("    models:");
      for (const entry of models) {
        lines.push(`      ${yamlKey(entry.id)}:`);
        if (entry.context_tokens !== null || entry.max_output_tokens !== null) {
          lines.push("        limit:");
          if (entry.context_tokens !== null) lines.push(`          context: ${entry.context_tokens}`);
          if (entry.max_output_tokens !== null) lines.push(`          output: ${entry.max_output_tokens}`);
        }
        // effort 档位没声明就不替模型吹它会思考；声明了就按真二进制
        // 自己播种的 thinking_config 形状写。
        if (entry.efforts.length > 0) {
          lines.push("        reasoning: true", "        thinking_config:", "          mode: switchable", '          default_value: "true"');
        }
        if (entry.multimodal !== null) lines.push(`        attachment: ${entry.multimodal}`);
      }
    }
    text = spliceOrRefuse(text, ["custom_provider", slug], lines);
  }
  if (model !== null) {
    text = spliceOrRefuse(text, ["defaultModel"], [`defaultModel: ${yamlScalar(mcodeModelRef(provider, model))}`]);
  }
  return {
    relative_path: "config.yaml",
    format: "yaml",
    content: finishYaml(text),
    limitations: [
      localized(loc("注释和未知字段逐字保留（只替换 NexusCore 管的块和 defaultModel 那一行）。", "Comments and unknown fields stay character for character (only the blocks NexusCore manages and the defaultModel line get replaced).")),
      localized(loc("defaultModel 那一行原有的行尾注释保不住，因为整行归 NexusCore 管。", "A trailing comment on the defaultModel line can't survive, because NexusCore manages that whole line.")),
      localized(loc("流式映射、锚点、tab 缩进、非 2 格缩进会明确拒绝，不猜。", "Flow mappings, anchors, tab indentation, and indentation that isn't two spaces get refused plainly rather than guessed at.")),
      ...(minimax
        ? [localized(loc("MiniMax 自己的端点走官方 minimax_api 形态（2026-12-21 真二进制真调用验过）。Base URL 的路径部分 mcode 不吃，区域由它自己的登录/环境决定。", "MiniMax's own endpoint uses the official minimax_api form (verified with a real call on 2026-12-21). mcode doesn't take the path part of the Base URL; region comes from its own sign-in and environment."))]
        : [localized(loc("自定义供应商还不够：mcode exec 要求这个数据目录先有 MiniMax 登录或官方 API Key 打底，不然退出码 3。这是它自己的门槛，NexusCore 不替你绕。", "A custom provider alone isn't enough: mcode exec wants this data directory to already hold a MiniMax sign-in or an official API key, or it exits 3. That's its own gate, and NexusCore won't work around it for you."))]),
    ],
  };
}

/**
 * Hermes 的命名供应商。官方 cli-config.yaml.example 给的正路：
 * `providers.<id>.key_env` 指一个环境变量名，密钥本身只在子进程 env。
 * A2 时以为只能走 argv，所以整家被阻塞；第六阶段真跑通了这条，
 * argv 和文件里都没有明文。
 *
 * memory 段一起受管，不是顺手：适配器每轮会把原生记忆关掉，
 * 不写进受管基线的话，下一轮漂移闸就会把我们自己上一轮的改动
 * 当成「用户在终端改过」拦下来。受管实例的原生记忆因此是关着的，
 * 想用 Hermes 自己的记忆就别把这个实例交给 NexusCore 管。
 */
function hermesConfig(instance: ExecutorInstanceView, provider: ProviderView, existing: string | null): NativeConfigFile {
  const id = providerNativeId(provider);
  const model = effectiveModel(instance, provider);
  let text =
    existing ??
    "# NexusCore 受管配置（Hermes）。手改会被漂移检测发现并请你三选一，不会静默覆盖。\n" +
      "# 凭据不在这个文件里：key_env 只是变量名，明文只在子进程环境里。\n";
  const lines: string[] = [`  ${yamlKey(id)}:`];
  if (provider.base_url !== null) lines.push(`    base_url: ${yamlScalar(provider.base_url)}`);
  lines.push(`    api_mode: ${provider.protocol === "anthropic_compat" ? "anthropic_messages" : "chat_completions"}`);
  if (provider.auth_type !== "none") lines.push('    key_env: "NEXUSCORE_HERMES_API_KEY"');
  if (model !== null) lines.push(`    model: ${yamlScalar(model)}`);
  text = spliceOrRefuse(text, ["providers", id], lines);
  const modelLines = ["model:"];
  if (model !== null) modelLines.push(`  default: ${yamlScalar(model)}`);
  modelLines.push(`  provider: ${yamlScalar(id)}`);
  text = spliceOrRefuse(text, ["model"], modelLines);
  text = spliceOrRefuse(text, ["memory"], [
    "memory:",
    "  memory_enabled: false",
    "  user_profile_enabled: false",
    "  nudge_interval: 0",
  ]);
  return {
    relative_path: "config.yaml",
    format: "yaml",
    content: finishYaml(text),
    limitations: [
      localized(loc("凭据只写变量名（key_env），明文在子进程环境里，不进这个文件也不进命令行。", "The credential appears only as a variable name (key_env); the plaintext lives in the child process environment, never in this file or on the command line.")),
      localized(loc("memory 段归 NexusCore 管且是关着的，不然每轮的记忆接管会和漂移检测打架。", "The memory section belongs to NexusCore and stays off; otherwise each turn's memory takeover would fight the drift check.")),
      localized(loc("配置和会话在实例自己的目录里，Python 依赖仍共享安装目录（tools/installs 软链），升级 Hermes 会动到共享的那半。", "Configuration and sessions live in the instance's own directory, while Python dependencies still share the install directory (tools/installs links), so upgrading Hermes touches that shared half.")),
      ...(provider.protocol === "anthropic_compat"
        ? [localized(loc("Anthropic 协议要 Hermes 自己装好 anthropic 包；云端那份安装里它缺着，运行时会当场报 ImportError。能用 OpenAI 兼容端点就优先用那个。", "The Anthropic protocol needs Hermes to have its anthropic package installed; the cloud install is missing it and fails with ImportError at runtime. Prefer an OpenAI-compatible endpoint when you have one."))]
        : []),
    ],
  };
}

/**
 * 生成这个实例的受管配置。`existing` 是相对路径 → 当前文件内容，
 * 生成器据此保未知字段；漂移判定不在这里，在 service 里比基线哈希。
 */
export function generateNativeConfig(
  instance: ExecutorInstanceView,
  provider: ProviderView,
  existing: Record<string, string | null>,
  options: { apiKey?: string | null } = {},
): NativeConfigResult {
  const support = HARNESS_PROVIDER_SUPPORT[instance.harness];
  if (support === undefined) {
    return { state: "no_managed_config", reason: localized(loc(`不认识的执行器 ${instance.harness}`, `Unknown executor ${instance.harness}`)), files: [] };
  }
  if (support.blocked_reason !== null && !provider.official) {
    return { state: "blocked", reason: localized(support.blocked_reason), files: [] };
  }
  if (provider.official) {
    return {
      state: "no_managed_config",
      reason:
        localized(loc("官方订阅的配置面是登录和模型目录。NexusCore 不往官方工具的目录里写供应商配置，", "The official subscription's configuration surface is the sign-in and the model catalog. NexusCore doesn't write provider configuration into the official tool's directory, and ")) +
        localized(loc("模型在运行时经它自己的参数传。", "the model travels through its own flags at runtime.")),
      files: [],
    };
  }
  switch (instance.harness) {
    case "cc-haha":
    case "claude-code":
      return {
        state: "ready",
        reason: null,
        files: [anthropicSettings(instance, provider, existing["settings.json"] ?? null)],
      };
    case "mcode":
      return {
        state: "ready",
        reason: null,
        files: [mcodeConfig(instance, provider, existing["config.yaml"] ?? null, options.apiKey ?? null)],
      };
    case "hermes":
      return {
        state: "ready",
        reason: null,
        files: [hermesConfig(instance, provider, existing["config.yaml"] ?? null)],
      };
    default:
      return { state: "no_managed_config", reason: localized(support.managed_config.note), files: [] };
  }
}

/**
 * 从外部改动里读回能确定的字段（漂移三选一的「以外部为准」）。
 * 只读 unambiguous 的：JSON 的 model / env.ANTHROPIC_BASE_URL，
 * YAML 的 defaultModel。读不确定的不猜，报告里说清哪些没同步。
 */
export function extractExternalChanges(
  harness: string,
  relativePath: string,
  content: string,
): { model: string | null; base_url: string | null; notes: string[] } {
  const notes: string[] = [];
  if (relativePath.endsWith(".json")) {
    try {
      const parsed = JSON.parse(content) as Record<string, unknown>;
      const env =
        parsed["env"] !== null && typeof parsed["env"] === "object"
          ? (parsed["env"] as Record<string, unknown>)
          : {};
      const model = typeof parsed["model"] === "string" ? parsed["model"] : null;
      const baseUrl = typeof env["ANTHROPIC_BASE_URL"] === "string" ? env["ANTHROPIC_BASE_URL"] : null;
      if (model !== null) notes.push(localized(loc(`模型按外部文件更新为 ${model}`, `Model updated from the external file to ${model}`)));
      if (baseUrl !== null) notes.push(localized(loc(`Base URL 按外部文件更新为 ${baseUrl}`, `Base URL updated from the external file to ${baseUrl}`)));
      notes.push(localized(loc("其余字段留在文件里并成为新基线，设置界面里看不到它们", "The other fields stay in the file and become the new baseline; the settings interface can't see them")));
      return { model, base_url: baseUrl, notes };
    } catch {
      return { model: null, base_url: null, notes: [localized(loc("外部文件不是合法 JSON，什么都没同步回设置", "The external file isn't valid JSON, so nothing synced back into Settings"))] };
    }
  }
  const match = /^defaultModel:[ ]+(.+)$/m.exec(content);
  let model: string | null = null;
  if (match !== null && harness === "mcode") {
    const raw = match[1]!.trim().replace(/^"|"$/g, "");
    model = raw.replace(/^custom_provider:[^/]+\//, "").replace(/^minimax\//, "");
    notes.push(localized(loc(`模型按外部文件更新为 ${model}`, `Model updated from the external file to ${model}`)));
  }
  notes.push(localized(loc("YAML 里其余改动留在文件里并成为新基线；供应商的 Base URL 没从文件反推，怕认错 slug", "The other YAML changes stay in the file and become the new baseline; the provider's Base URL wasn't inferred back from the file, for fear of picking the wrong slug")));
  return { model, base_url: null, notes };
}
