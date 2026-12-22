# A9 适配器公共运行时（2026-12-20）

七家以前各抄一份进程循环、成功判定和错误处理，抄错的地方也各不一样。
现在公共语义只有一份，在 `apps/server/src/adapters/common/`，适配器
只留自家的协议映射。

## 公共语义

- **进程**（`process.ts`）：`.cmd/.bat` 一律经 `cmd.exe /d /s /c`，
  JS 入口用 node，`.py` 用给定的 python。POSIX 独立进程组、取消整树
  清理；taskkill 不在 PATH 时回退 `child.kill()`，异步 error 有监听，
  一个 ENOENT 不再带走 runtime（`main.ts` 还有进程级兜底）。长静默
  只发「仍在运行」，绝不判失败；stdout 关了进程不退，宽限后整树杀；
  exit 抢在 stdout 最后一块前面到时继续读到 stdout 真关。
- **成功判定**只有 `finalizeRun` 一份：有文本没终局算成功但记降级，
  退出码 0 加零文本是协议不匹配、附原始输出摘要。未知事件计数加
  采样，超阈值警告变成 `PROTOCOL_MAY_HAVE_CHANGED`；诊断（未知事件、
  无效行、截断、降级、注入构成、耗时）进收据的 `diagnostics_json`。
- **错误**（`errors.ts`）：判据来自 A2 探针，认证半边复用 A6 的
  `classifyAuthFailure`（此前生产代码没人调用它）。每类带处置语义，
  团队重试改调同一份白名单，使命的额度判定认新码。限流/额度/封禁
  没录到真实形态，evidence 如实标 `pending_real_call`。
- **用量**（`usage.ts`）：未知保持 null 不报零；Codex 的线程累计减
  轮次基线发本轮快照（契约语义同步改成 `cumulative_snapshots`）。
- **断路器与转移链**（`breaker.ts`）：按实例优先，状态存 `app_kv`
  重启不失忆；认证一次就断、限流三次，冷却到点放一轮试探。转移链
  默认空，链外一律停下来等青柠，不悄悄切付费来源。API 在
  `/api/v1/breakers`，修好了登录可以手动闭合。
- **秘密扫描**（`secret-scan.ts`）：每条运行路径都过，命中只记类型
  不记值。现在是提醒不拦截——没有「拦下来问」的界面之前硬拦等于
  真想把 Key 交给 agent 时完全没路。完整规则归 C5。

## prompt 不再进 argv

Claude Code 和 cc-haha 走 stdin（删了 `-p @文件`，A2 实测它不展开，
模型只收到路径字符串）；Antigravity 走 stdin 的 stream-json，删了
16000 字拒绝；Hermes chat 用 `--query-file` 受限临时文件加
`--format stream-json`。effort 列表按实测分开：官方没有 `auto`，
cc-haha 传 `auto` 是硬错误。

## 还没验证的（如实说）

- agy 的成功轮次：终局形状来自 A2 的错误轮次加官方文档，成功轮次
  要青柠自己登录一次才有（账号之前被 403 过，无 API key 路径）。
- cc-haha 的 stdin 和 Claude 同族，但没真跑过，状态不抬。
- Hermes chat 的工具卡片形状待真实调用；`--resume` 在旗表里、
  result 带 session_id，但续接没真测。
- DSH 8 KiB 截断的全文回退是 A12 的 BUG-A12-1，这里只把截断标记
  进诊断，没越界修。
- Codex `total/last` 的字段语义还没真实调用对过账，A19 对不上就
  改声明。
- 收据诊断占了迁移 v11，并行施工线也可能占 v11，合并时可能要改号。

## 真调用证据

Claude Code 的 stdin 投递真跑了一轮（`docs/evidence/a9/claude-code-stdin-real-call.json`）：
官方二进制、MiniMax 的 Anthropic 兼容端点、`MiniMax-M3.1-Flash`，
prompt 只走 stdin，模型回了约定的标记，用量和会话都正常落事件，
耗时 3.6 秒。这一轮还顺手抓到两个真问题：不带代理时上游回 `EPROTO`，
分类器当时不认（现在认了，归 network）；真实流里有一条 `system/status`
进度帧，诊断先把它记成未知事件——这正是诊断该干的活，现在按良性帧收编。
