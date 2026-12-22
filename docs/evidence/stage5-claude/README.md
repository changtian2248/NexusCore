# 第五阶段 A17+A13：Claude Code 与 cc-haha 收口

## cc-haha 续接失败的根因（不是它坏了，是我们切了工作区）

团队真测里阿乙的原生会话总是 `SESSION_NOT_FOUND`，lead 和阿甲全程
正常，之前靠降级交接绕过去。2026-12-21 用本地 Anthropic 兼容桩对
官方 sidecar 做黑盒对照，结论很干净：

| 场景 | 结果 |
|---|---|
| 同 cwd 续接 | 成功 |
| 换 cwd 裸传 ID | `No conversation found with session ID`，退出 1 |
| 四个会话同 home 同 cwd 并发、长轮次交错启动 | 全部续得上，不是并发竞态 |
| 模型在 Bash 里 `cd` 走 | 会话文件不动，不是它 |
| 换 cwd 按 transcript 路径续接 | 成功 |
| 官方 Claude Code 2.1.353 换 cwd 裸传 ID | 成功（官方文档：按 ID 跨项目找，重复副本才报 not-found） |

两家都把会话写在 `CLAUDE_CONFIG_DIR/projects/<cwd slug>/<id>.jsonl`，
但 cc-haha v0.9.6 只在当前 cwd 的项目目录里找 ID。阿乙是唯一被派了
任务的成员：任务隔离把它的会话工作区切进隔离目录、收尾切回主工作区，
之后的唤醒就在主工作区里找一个写在隔离区 slug 下的会话。这也解释了
为什么 Claude 团队没事、为什么降级后的新会话能跑（新会话直接开在
主工作区）。B6 后来让 waiting 任务不切走，只盖住了这一种情况；
任务做完再聊天、换个任务、用户自己改工作区，全都会再撞上。

修复在适配器层：续接前在受管配置目录里按文件名找 transcript
（只列文件名和 mtime，不读内容），找得到就把路径传给 `--resume`，
找不到裸传 ID 让工具自己报错。两家共用
`apps/server/src/adapters/common/claude-transcript.ts`。顺带修了错误
文本：续接失败的真话在 `result.errors[]` 里，以前只读 `result` 字段，
用户看到的永远是「cc-haha 返回错误」。

## 真验收（stage5-real.json）

全新数据目录走产品正门，MiniMax 国内端点，没登录任何账号。
Claude 跑完骨架：Read+Write（入参完整，output.txt 独立复核）、暗号
续接、约 1.8 万字长 prompt 走 stdin、真取消 sleep 60、九张收据对账、
关 app 重开同一数据目录再续接。cc-haha 跑根因场景：隔离目录开会话、
工作区切回主目录后唤醒、重启后再续，原生 ID 全程不变（修复前这一
步必失败；模型这轮还自己写了长期记忆，所以暗号本身不是唯一证据，
ID 稳定加轮次成功才是）。第二供应商是本地 Anthropic 兼容桩——真
HTTP 真 SSE，内容是定的，证明供应商切换、7899 不在也能跑、流式逐片，
不证明模型能力。Grok 没账号，没有冒充。

真跑还抓到一个流式 bug：cc-haha 把一条消息按块拆成多个 assistant
帧（先 thinking 后 text），按「消息」记去重标记会在第一个帧被清掉，
整段文本双份。现在文本和推理分开记，`message_start` 才清，夹具也
改成了真 stdout 的形状。

输出记账：三轮完整剧本收据输出 1407+1302+2004，外加一次单发抓取 3，
共 4716；每轮剧本里有 33 是本地桩不花钱，所以真花 MiniMax 的是
4716-99=4617 个输出 tokens。Key 全目录扫描 0。

## 没绑供应商时沿用用户当前供应商（同日黑盒补的）

光拆掉 Grok 硬编码还不够：`CLAUDE_CONFIG_DIR` 指着受管隔离目录时，
CLI 不会回头看 `HOME/.claude/settings.json`，空隔离目录直接
`Not logged in`（对照组把配置目录指回用户目录就正常打到桩）。
`providers.json` 放进隔离目录 `cc-haha/` 下 CLI 也不认，那是桌面端
索引。CLI 认 settings：`--settings` 指用户 settings 能跑，但两个
`--settings` 只有第一个生效，靠不了 CLI 合并。所以没绑供应商时，
适配器把用户 settings.json 里供应商那部分白名单抄进受限临时文件
（0600、用完即删；hooks/permissions 不带），记忆开关自己叠。官方
订阅实例不继承，免得用户供应商漏进登录 home。没拿青柠机器的真实
settings 验过，桩对照 + 单测就是目前的证据。

## 还没验的

- 两家的真账号登录。Claude 的 `auth login/logout/status` 和旗标
  零成本确认过（2.1.353，status 回 JSON），登录拉起现在用适配器
  探测到的真入口，不再只查 PATH；但流程本身要账号，没跑。
- `.cmd` shim 真启动：这台机器是 Linux，cmd.exe 那条只有单测。
- providers.json 导入没拿真实文件验过。公开文档只给了位置没给
  形状，解析是防御式的，预览会明说认出了什么、没认出什么。
- cc-haha 合法接入确认还挂在拍板清单上，这条线只做了技术改造。
- 供应商导入目前只有 API+CLI，桌面 UI 还没有入口。
