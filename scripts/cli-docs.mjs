#!/usr/bin/env node
// 生成 CLI 覆盖盘点和中英命令手册。
//
// 为什么是生成不是手写：242 条命令手抄一遍，抄完那天就开始过期。
// 这里直接读命令表（帮助文本的同一份来源），再读 apps/server/test/cli.test.ts
// 看每条命令在测试里真跑到什么程度：
//   A 成功路径真测过  B 只测到服务端明确拒绝  C 还没测
// 手册只收 A。B 和 C 只出现在覆盖表里，并且写清卡在哪。
// 路由那一侧现扫服务端源码的注册，所以服务端加了路由没加命令，
// 覆盖表里立刻多一行「没有命令」。
//
// 用法：先构建服务端，再 node scripts/cli-docs.mjs
import { readFileSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const { COMMANDS } = await import(pathToFileURL(join(ROOT, "apps/server/dist/cli/main.js")).href);

/* ---------- 测试证据 ---------- */
const test = [
  readFileSync(join(ROOT, "apps/server/test/cli.test.ts"), "utf8"),
  existsSync(join(ROOT, "apps/server/test/stage89-cli.test.ts"))
    ? readFileSync(join(ROOT, "apps/server/test/stage89-cli.test.ts"), "utf8")
    : "",
].join("\n");
const names = COMMANDS.map((c) => c.path.join(" ")).sort((a, b) => b.split(" ").length - a.split(" ").length);
const evidence = new Map(); // name -> {ok:boolean, refusals:Set<number>}
for (const line of test.split("\n")) {
  // 一行里可能有多次调用；按参数数组切。
  for (const match of line.matchAll(/\[(?:"[a-z][a-z0-9-]*"(?:, )?)+\]/g)) {
    const tokens = [...match[0].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    const name = names.find((n) => n.split(" ").every((part, i) => tokens[i] === part));
    if (!name) continue;
    const after = line.slice(match.index + match[0].length, match.index + match[0].length + 60);
    const expect = Number(after.match(/expect: (\d+)/)?.[1] ?? 0);
    const entry = evidence.get(name) ?? { ok: false, refusals: new Set() };
    if (expect === 0) entry.ok = true;
    else entry.refusals.add(expect);
    evidence.set(name, entry);
  }
}
// 参数数组里带变量的调用上面那条正则抓不到（["session","show",s.id]），
// 再扫一遍：只看数组开头连续的字符串。
for (const line of test.split("\n")) {
  for (const match of line.matchAll(/\[((?:"[a-z][a-z0-9-]*", )+"?[^\]]*)\]/g)) {
    const head = match[1].match(/^(?:"[a-z][a-z0-9-]*"(?:, )?)+/)?.[0] ?? "";
    const tokens = [...head.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    const name = names.find((n) => n.split(" ").every((part, i) => tokens[i] === part));
    if (!name) continue;
    const after = line.slice(match.index + match[0].length, match.index + match[0].length + 60);
    const expect = Number(after.match(/expect: (\d+)/)?.[1] ?? 0);
    const entry = evidence.get(name) ?? { ok: false, refusals: new Set() };
    if (expect === 0) entry.ok = true;
    else entry.refusals.add(expect);
    evidence.set(name, entry);
  }
}
const levelOf = (name) => (evidence.get(name)?.ok ? "A" : evidence.has(name) ? "B" : "C");

/* ---------- 服务端路由 ---------- */
function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []);
}
const routes = [];
for (const file of walk(join(ROOT, "apps/server/src"))) {
  const source = readFileSync(file, "utf8");
  for (const m of source.matchAll(/\.(get|post|put|patch|delete)(?:<[^>]*>)?\(\s*"(\/api\/v1\/[^"]+)"/g)) {
    routes.push({ method: m[1].toUpperCase(), path: m[2] });
  }
  for (const m of source.matchAll(/method:\s*"(GET|POST|PUT|PATCH|DELETE)",\s*url:\s*"(\/api\/v1\/[^"]+)"/g)) {
    routes.push({ method: m[1], path: m[2] });
  }
}
const norm = (p) => p.replace(/:[A-Za-z_]+/g, ":x").replace(/\{[^}]+\}/g, ":x");
const routeToCommand = new Map();
for (const command of COMMANDS) {
  if (command.route) routeToCommand.set(`${command.method} ${norm(command.route)}`, command.path.join(" "));
}
// 有处理函数的命令内部调的路由，命令表里没声明，在这里补上对账。
const HANDLER_ROUTES = {
  "session send": [["POST", "/api/v1/sessions/:id/messages"]],
  "session attach": [["POST", "/api/v1/sessions/:id/attachments"]],
  "session attachment-download": [["GET", "/api/v1/attachments/:id/content"]],
  "session export": [["GET", "/api/v1/sessions/:id/export"]],
  "artifact export": [["GET", "/api/v1/artifacts/:id/export"]],
  search: [["GET", "/api/v1/search"]],
  "session events": [["GET", "/api/v1/events"]],
  events: [["GET", "/api/v1/events"]],
  "approval decide": [["GET", "/api/v1/approvals/:id"], ["POST", "/api/v1/approvals/:id/decide"]],
  "approval decide-many": [["POST", "/api/v1/approvals/batch-decide"]],
  "backup create": [["POST", "/api/v1/backups"]],
  "backup restore": [["POST", "/api/v1/backups/:id/restore"]],
  "backup export": [["GET", "/api/v1/backups/:id/export"]],
  "ui-pack import": [["POST", "/api/v1/ui-packs/import"]],
  "provider credential import": [["POST", "/api/v1/providers/:id/credential/import"]],
  "instance credential import": [["POST", "/api/v1/instances/:id/credential/import"]],
  "provider proxy-credential import": [["POST", "/api/v1/providers/:id/proxy-credential/import"]],
  "instance proxy-credential import": [["POST", "/api/v1/instances/:id/proxy-credential/import"]],
  "mission policy-evaluate": [["POST", "/api/v1/missions/:id/policy/evaluate"]],
  health: [["GET", "/api/v1/health"]],
  runtime: [["GET", "/api/v1/runtime"]],
  doctor: [["GET", "/api/v1/health"], ["GET", "/api/v1/harnesses"]],
};
for (const [name, list] of Object.entries(HANDLER_ROUTES)) {
  for (const [method, path] of list) routeToCommand.set(`${method} ${norm(path)}`, name);
}

/* ---------- 还没真测的，写清卡在哪 ---------- */
const BLOCKED = {
  "approval decide-many": "测试里那条是写到工作区外的高风险条目，服务端不许批量批准，所以只测到拒绝和退出 6；批量批准低风险条目还没测",
  login: "要真账号登录，这条线不登录任何账号",
  "install job-create": "要联网真装一家执行器",
  "instance login": "要真账号登录，这条线不登录任何账号",
  "install slot-delete": "没真装过就没有槽位可删",
  "install job-cancel": "同上",
  "memory injection-rollback": "要一次真注入留下的清单和真执行器目录",
  "install run": "要联网真装一家执行器",
  "install versions": "要联网查版本；测试只验了未知执行器的 404",
  "install job": "没真装过就没有安装任务可查",
  "install cancel": "同上",
  "install job-delete": "同上",
  "install repair": "同上，要先有一家真装坏的",
  "install uninstall": "同上",
  "install use": "要真装出两个版本才谈得上切换",
  "instance session": "实例是 claude-code 的，这台机器没装那一家；测到服务端明确拒绝（退出 6）",
  "session instance bind": "要一家真执行器的会话和同家实例；测到跨家绑定的明确拒绝",
  "team member instance bind": "同上，测到跨家拒绝",
  "team member reset": "成员得先 failed/stopped，mock 跑不出这个状态",
  "team task merge": "要真隔离工作区里的真改动",
  "team task rollback": "同上",
  "team task adjudicate": "要两个成员真把同一任务跑出分歧",
  "team approval approve": "要团队真跑出待审批的工具调用",
  "team approval reject": "同上",
  "memory dream rollback": "只有已完成的 AutoDream 能回滚；测试里那次取消了",
  "memory rule-proposal-respond": "要先有真规则提案，mock 产生不了",
  "memory legacy-import": "要一份旧版记忆目录夹具",
  "harness canary": "要真调模型花钱",
  "instance canary": "同上",
  "provider connection-test": "real_call 要真调用；零费用那档在测试里跑过",
  "import-plan confirm-auth": "会真搬登录态文件，测试不碰账号材料",
  "install updates": "要联网查 registry；离线时它诚实报未知，但测试不该依赖网络在不在",
  "install slot-lock": "没真装过就没有槽位可锁；测到不存在槽位的明确 404",
  "team task handoff-update": "要真跑完的任务才有交接包；测到不存在交接包的明确 404",
  "memory takeover-verify": "零费用那档跑过；真调用验证要花钱",
};
const blockedNote = (name) =>
  BLOCKED[name] ?? Object.entries(BLOCKED).find(([k]) => name.startsWith(k))?.[1] ?? "这条线还没排到，命令在、证据不在";

const byLevel = { A: [], B: [], C: [] };
for (const c of COMMANDS) byLevel[levelOf(c.path.join(" "))].push(c);
const uncovered = routes.filter((r) => !routeToCommand.has(`${r.method} ${norm(r.path)}`));

/* ---------- 覆盖表 ---------- */
const group = (c) => c.path[0];
function commandRows(list, lang = "zh") {
  return list.map((c) => {
    const name = c.path.join(" ");
    const level = levelOf(name);
    const route = c.route ? `\`${c.method} ${c.route}\`` : "本地 / 组合";
    const note = level === "A" ? "" : blockedNote(name);
    return `| \`nexuscore ${name}\` | ${c.summary[lang]} | ${route} | ${level} | ${note} |`;
  });
}
const coverage = `# CLI 覆盖盘点：UI 操作面 vs 命令面

> 这一份由 \`scripts/cli-docs.mjs\` 生成，别手改。命令那一侧读命令表，
> 路由那一侧现扫服务端源码，验证等级读 \`apps/server/test/cli.test.ts\` 里
> 真跑过的调用。所以它不会悄悄过期：服务端加了路由没加命令，下面立刻
> 多一行；命令没进测试，等级就是 C，装不出来。

## 先说结论

桌面 UI 本来就基本是壳。它在 \`apps/desktop/renderer/src/lib/api.ts\` 和
\`features/m5/*\`、\`features/ct5/*\` 等客户端里全走服务端 REST，没有发现
需要搬到共用层的大块私藏业务逻辑。真正缺的是命令面本身：这一刀之前，
仓库里唯一叫 CLI 的东西是 \`apps/server/src/tool-bridge/cli.ts\`，那是轮次内
工具桥，靠轮次 capability 提供 \`list\` / \`call\`，不是产品 CLI。

现在服务端有 **${routes.length} 条 \`/api/v1\` 路由注册**，命令表有
**${COMMANDS.length} 条命令**。CLI 不直连 SQLite，它和 UI 调同一套服务端
REST，所以预算闸、审批、记忆强制和单实例锁只有一份实现。服务端没起时
CLI 自己拉起一个；桌面开着时它读数据目录里的 \`runtime/server.json\` 接上
同一个实例。

| 等级 | 条数 | 意思 |
| --- | ---: | --- |
| A | ${byLevel.A.length} | 成功路径在测试里真跑过，进了命令手册 |
| B | ${byLevel.B.length} | 只测到服务端明确拒绝（退出码对、错误码对），没测到成功 |
| C | ${byLevel.C.length} | 命令在，证据不在 |

B 不冒充 A。执行器用的是 mock，供应商上游是本机小 HTTP 服务，审批用的是
脚本化适配器，所以 A 证明的是 CLI 到服务端的接线，不是任何一家真实执行器
的端到端。

## 没有命令的路由（${uncovered.length} 条）

${uncovered.length ? uncovered.map((r) => `- \`${r.method} ${r.path}\``).join("\n") : "没有。"}

\`POST /api/v1/memory/tools/:tool\` 是轮次内工具桥给执行器用的，靠轮次 capability 鉴权，人不该在终端里调它——人调的是 \`memory\` 那组命令。\`POST /api/v1/ui-packs/:id/credential\` 是宿主桥给 UI 包签短期凭据的口，凭据不该出现在终端输出和 shell 历史里，故意不做命令（确认能力有 \`ui-pack confirm-capabilities\`）。静态 UI 包文件、SDK 脚本和 WebSocket 同样没做成命令：前两个是给浏览器喂的资源，
事件走 REST 轮询（\`nexuscore events\`），脚本里反而更好用。

## 只属于界面的东西

主题、外观和置顶会话以前只在 UI 的 \`localStorage\` 里，备份带不走；现在
服务端为准（\`preference list/set\`），终端里也读写同一份。留在界面里的只有
语言选择本身和 UI 包自己的存储：CLI 跟随系统语言，\`--lang\` 能盖，每个
请求还盖上 Accept-Language，服务端文案跟同一门语言（docs/I18N.md）。

## 全部命令

| 命令 | 做什么 | 路由 | 等级 | 没真测的话卡在哪 |
| --- | --- | --- | --- | --- |
${commandRows(COMMANDS).join("\n")}
`;
writeFileSync(join(ROOT, "docs/CLI_COVERAGE.md"), coverage);

/* ---------- 手册 ---------- */
const EXIT_TABLE = {
  zh: [
    [0, "成功"], [1, "服务端内部错误，或者你等的那一轮失败了"], [2, "用法错了：命令、选项或必填项"],
    [3, "没授权"], [4, "找不到"], [5, "服务端不可达、拉不起来，或者等超时"],
    [6, "状态冲突（比如审批已经批过了）"], [7, "服务端校验没过"],
  ],
  en: [
    [0, "Success"], [1, "Server error, or the turn you waited for failed"], [2, "Usage: command, option or required value"],
    [3, "Not authorized"], [4, "Not found"], [5, "Server unreachable, would not start, or the wait timed out"],
    [6, "State conflict (the approval was already decided, say)"], [7, "The server rejected the values"],
  ],
};

function manual(lang) {
  const zh = lang === "zh";
  const t = zh
    ? {
        title: "# NexusCore 命令手册",
        intro: `桌面 UI 只是壳。终端里敲的 \`nexuscore\` 和桌面调的是同一个服务端、
同一份数据，预算闸、审批和记忆强制都只有一份实现，所以两边不会各说各话。

这一份只写**在测试里真跑通过**的命令（${byLevel.A.length} 条）。命令在、
证据还不在的那些在 [CLI_COVERAGE.md](CLI_COVERAGE.md) 里，并且写清了卡在哪。
手册由 \`scripts/cli-docs.mjs\` 从命令表生成，所以它和 \`nexuscore --help\`
永远是同一份说法。`,
        start: `## 先跑起来

\`\`\`sh
nexuscore --help
nexuscore session create --harness mock --title "第一条"
nexuscore session send <会话 id> --wait 你好
\`\`\`

服务端不用你先开。CLI 先看数据目录里的 \`runtime/server.json\`：桌面开着，
它就接上那个实例；没人开着，它自己在后台拉起一个，日志写在
\`<数据目录>/runtime/cli-server.log\`。不想让它自作主张就加 \`--no-start\`，
那它会明确失败，而不是假装连上了。

数据目录的顺序是 \`--data-dir\`、\`NEXUSCORE_DATA_DIR\`、\`~/.nexuscore\`，
和桌面一致。显式给了 \`--server\` 时 CLI 绝不会在本地另开一个冒充它，
令牌只从 \`NEXUSCORE_AUTH_TOKEN\` 读。

## 装完桌面，终端里就有

- **Linux .deb**：\`/usr/bin/nexuscore\` 是 CLI，桌面是 \`nexuscore-desktop\`。
  免 root 的装法跑 \`/opt/nexuscore/install-cli.sh\`，它把 shim 放进
  \`~/.local/bin\`，PATH 没配好时会告诉你该加哪一行，不偷偷改你的 shell 配置。
  AppImage 没法往 PATH 里装东西，从 \`./NexusCore.AppImage cli session list\` 进。
- **Windows**：安装器把 \`<安装目录>\\bin\` 写进当前用户 PATH。进 PATH 的不是
  安装根目录，因为根目录里有 \`NexusCore.exe\`，PATHEXT 会让它永远盖住 CLI。
  已经开着的终端不会自动认新 PATH，关掉重开即可。卸载会把那一段摘干净。

CLI 用随包的 Node 跑，你机器上有没有 Node 都无所谓。

## 语言

顺序是 \`--lang\`、\`NEXUSCORE_LANG\`、\`LC_ALL\`、\`LC_MESSAGES\`、\`LANG\`、
\`LANGUAGE\`、系统 locale。\`zh*\` 用中文，其余用英文，不猜第三种。

服务端也跟这门语言走：CLI 每个请求都盖 Accept-Language，错误
\`message\` / \`hint\`、能力矩阵和诊断按它出中英。给模型看的提示词、交接包
和写进库的历史不跟界面语言走，CLI 原样透传。脚本还是请认稳定的
\`error.code\`，别认文案。

## 脚本里怎么用

\`--json\` 才是脚本契约，它原样透传服务端的 JSON。给人看的表格会遮盖
token、secret 这类字段，但形状不保证稳定，别去解析它。

| 退出码 | 意思 |
| ---: | --- |
${EXIT_TABLE.zh.map(([c, d]) => `| ${c} | ${d} |`).join("\n")}

结构化请求支持 \`--body\`、\`--body-file\` 和 stdin，合并顺序是命令默认值、
文件、显式选项、路径参数。必填项在合并后才检查，所以 body 文件可以满足
必填项。

密钥不收命令行明文——命令行会进 shell 历史和进程列表。用
\`--secret-env NAME\` 或 \`--secret-stdin\`；导入凭据文件时是服务端自己读文件。

破坏性操作在交互终端会先问，非交互必须带 \`--yes\`。`,
        commands: "## 命令",
        usage: "用法", options: "选项", required: "必填", example: "例子",
        option: "选项", value: "取值", meaning: "说明",
        confirm: "会删东西或改状态，非交互要 `--yes`。",
      }
    : {
        title: "# NexusCore CLI Manual",
        intro: `The desktop UI is only a shell. \`nexuscore\` in a terminal talks to the
same server and the same data, so the budget gate, approvals and memory
enforcement exist exactly once and the two surfaces cannot disagree.

This manual only documents commands whose success path **actually runs in the
test suite** (${byLevel.A.length} of them). Commands that exist without that
evidence live in [CLI_COVERAGE.md](CLI_COVERAGE.md), with the blocker named.
\`scripts/cli-docs.mjs\` generates this file from the command table, so it and
\`nexuscore --help\` can never drift apart.`,
        start: `## First run

\`\`\`sh
nexuscore --help
nexuscore session create --harness mock --title "first one"
nexuscore session send <session id> --wait hello
\`\`\`

You do not start the server first. The CLI reads \`runtime/server.json\` in the
data directory: if the desktop is open it attaches to that instance, and if
nothing is running it starts one in the background, logging to
\`<data dir>/runtime/cli-server.log\`. Pass \`--no-start\` if you would rather it
failed loudly than started anything.

The data directory resolves from \`--data-dir\`, then \`NEXUSCORE_DATA_DIR\`, then
\`~/.nexuscore\` — the same order the desktop uses. An explicit \`--server\` is
never impersonated by a local server, and its token comes only from
\`NEXUSCORE_AUTH_TOKEN\`.

## Installed with the desktop

- **Linux .deb**: \`/usr/bin/nexuscore\` is the CLI; the desktop is
  \`nexuscore-desktop\`. For a rootless install, run
  \`/opt/nexuscore/install-cli.sh\`, which puts a shim in \`~/.local/bin\` and
  tells you the PATH line to add instead of editing your shell profile behind
  your back. An AppImage cannot install anything onto PATH, so use
  \`./NexusCore.AppImage cli session list\`.
- **Windows**: the installer adds \`<install dir>\\bin\` to your user PATH. It
  deliberately does not add the install root, because \`NexusCore.exe\` lives
  there and PATHEXT would let it shadow the CLI forever. Terminals that are
  already open will not see the new PATH; open a new one. Uninstall removes
  exactly that segment.

The CLI runs on the bundled Node, so your machine does not need one.

## Language

Resolution order: \`--lang\`, \`NEXUSCORE_LANG\`, \`LC_ALL\`, \`LC_MESSAGES\`,
\`LANG\`, \`LANGUAGE\`, then the system locale. \`zh*\` gets Chinese and
everything else gets English; a third language is not guessed at.

The server follows the same language: the CLI stamps Accept-Language on
every request, so error \`message\` / \`hint\`, the capability matrix and
diagnostics come back in it. Prompts meant for models, handoff packages and
history already in the database do not follow the interface language, and
the CLI passes them through untouched. Scripts should still match on the
stable \`error.code\`, never on the prose.

## Scripting

\`--json\` is the contract; it passes the server's JSON through untouched. The
human tables mask token-shaped fields, but their shape is not a promise.

| Exit code | Meaning |
| ---: | --- |
${EXIT_TABLE.en.map(([c, d]) => `| ${c} | ${d} |`).join("\n")}

Structured requests accept \`--body\`, \`--body-file\` and stdin, merged as
command defaults, then the file, then explicit options, then path arguments.
Required values are checked after the merge, so a body file can satisfy them.

Secrets never travel as command-line arguments, because those land in shell
history and the process list. Use \`--secret-env NAME\` or \`--secret-stdin\`;
credential imports let the server read the file itself.

Destructive commands ask first in an interactive terminal and require \`--yes\`
otherwise.`,
        commands: "## Commands",
        usage: "Usage", options: "Options", required: "required", example: "Example",
        option: "Option", value: "Value", meaning: "Meaning",
        confirm: "Deletes or rewrites state; non-interactive use needs `--yes`.",
      };

  const sections = [];
  let current = null;
  for (const command of byLevel.A) {
    if (group(command) !== current) {
      current = group(command);
      sections.push(`\n### ${current}\n`);
    }
    const name = command.path.join(" ");
    const args = (command.args ?? []).map((a) => (a.rest ? `<${a.name}...>` : a.optional ? `[${a.name}]` : `<${a.name}>`)).join(" ");
    sections.push(`#### \`nexuscore ${name}\`\n`);
    sections.push(`${command.summary[lang]}。\n`.replace("。\n", zh ? "。\n" : ".\n"));
    if (command.detail) sections.push(`${command.detail[lang]}\n`);
    sections.push(`\`\`\`sh\nnexuscore ${name}${args ? ` ${args}` : ""}${command.options?.length ? " [options]" : ""}\n\`\`\`\n`);
    const opts = [...(command.args ?? []).map((a) => [`<${a.name}>`, a.optional ? "" : t.required, a.help[lang]]),
      ...(command.options ?? []).map((o) => [
        `\`--${o.name}${o.type === "flag" ? "" : ` <${o.type}>`}\``,
        [o.required ? t.required : "", o.choices ? o.choices.join(" \\| ") : "", o.default !== undefined ? `= ${JSON.stringify(o.default)}` : ""].filter(Boolean).join(" "),
        o.help[lang],
      ])];
    if (opts.length) {
      sections.push(`| ${t.option} | ${t.value} | ${t.meaning} |\n| --- | --- | --- |`);
      for (const row of opts) sections.push(`| ${row.join(" | ")} |`);
      sections.push("");
    }
    if (command.confirm) sections.push(`${t.confirm}\n`);
    sections.push(`\`\`\`sh\n${command.example}\n\`\`\`\n`);
  }
  return `${t.title}\n\n${t.intro}\n\n${t.start}\n\n${t.commands}\n${sections.join("\n")}`;
}
writeFileSync(join(ROOT, "docs/CLI_命令手册_zh-CN.md"), manual("zh"));
writeFileSync(join(ROOT, "docs/CLI_MANUAL_en.md"), manual("en"));
console.log(`commands ${COMMANDS.length}  A ${byLevel.A.length}  B ${byLevel.B.length}  C ${byLevel.C.length}`);
console.log(`routes ${routes.length}  without a command ${uncovered.length}`);
console.log("B:", byLevel.B.map((c) => c.path.join(" ")).join(", "));
console.log("C:", byLevel.C.map((c) => c.path.join(" ")).join(", "));
console.log("uncovered:", uncovered.map((r) => `${r.method} ${r.path}`).join(", "));
