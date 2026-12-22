# 第七阶段附件探针和真测（2026-12-21）

探针图：四位数字 `7391` 加红色横条。能力声明（`apps/server/src/work/input.ts`）
全部按这里的事实定，界面和 CLI 读同一张表。

## 每家到哪一层，别混

| 家 | 图片路径 | 证据等级 |
|---|---|---|
| MiniMax-M3.1-Flash 本身 | Anthropic / OpenAI 两种兼容协议都认图 | **真模型答对** `7391` 和 `red`（direct-minimax.json，输出 33 / 46 token） |
| mcode | 原生 `--file <path>`，可重复 | **产品正门真跑答对**：上传接口 → `attachment_ids` → 「数字是 7391，横条是红色」（real-e2e.json，输出 15） |
| DSH | 没有附件旗；副本进工作区 `.nexuscore/attachments/`，自带 `read_image` 打开 | **产品正门真跑答对** `7391`，工具记录有 `read_image`（输出 129）；探针轮也答对过（62） |
| Hermes | gateway 只收文本；副本进工作区，`vision_analyze` 看 | **探针真跑答对** `7391`（probe-dsh-hermes.json，输出 264）。正式附件接口没复跑 Hermes，路径和 DSH 同一条，但没跑就是没跑 |
| Claude Code | `--input-format stream-json` 图片块 | **桩捕获**：本地 Anthropic 兼容桩收到完整 base64 图片块（19556 字符）和文本，进程退出 0。桩只证明 CLI 真把图片块发给供应商，不证明模型答对 |
| cc-haha | 同上（官方 sidecar，`cli --app-root`） | **桩捕获**，同上口径。没读 cc-haha 源码 |
| Codex / Antigravity | 没探 | 本线不碰青柠的 Codex 账号，agy 没登录。代码里图片发送前直接拦下，界面不画图片入口 |

文本附件五家统一内联进 prompt并标「文本内联」，不冒充原生附件；真测里 mcode
读了文本附件里的约定并回了错误码前缀（输出 899）。zip、exe 等其他二进制按内容
签名拒收，提示放进工作区让模型用工具处理。

## 同一剧本里还真跑了什么

- **队列**：mcode 第一轮在跑时第二条经 HTTP 进队列（`queued:true`，响应明说
  这家没有中途插话通道），轮次结束自动续发并成功。
- **交接**：mcode 会话交接给 DSH，新会话第一轮答出错误码前缀 QN-7 和只用
  SQLite。诚实口径：mcode 当轮还把约定写进了项目记忆，DSH 的回答引用了记忆
  条目，所以这不是「只靠交接包」的纯净证明；交接包里确实带了用户逐轮原话
  （预览接口和服务端测试验过），但两条路都通时分不开功劳。

## 花费

正式真测剧本输出合计 **1981 token**（预定上限 20000）。探针已知输出：像素图
Anthropic 153、清晰图 Anthropic 33 / OpenAI 46、DSH 62、Hermes 264。第一次
OpenAI 像素图探针以 `max_tokens=600` 以 length 结束，确切 usage 没留住（结果
文件被第二次探针覆盖），所以探针总数只能给区间，不编精确数。像素字体那张图
模型读成 7531，换 DejaVu 真字体后才算数——探针图本身也得可信。

密钥只从 `~/.nexuscore-secrets/minimax.env` 读进子进程，证据和数据目录事后
扫过，零命中。
