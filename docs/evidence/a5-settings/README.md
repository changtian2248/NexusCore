# A5 统一设置界面与模型目录：走查证据

2026-12-20 在云端隔离目录跑的。脚本是
`apps/desktop/renderer/scripts/interact-a5-settings.mjs`，操作记录和七家能力真值在
`walkthrough.json`，截图是无头 Chrome 的真渲染，不是组件快照。

## 这证明了什么，没证明什么

后端、Vite、浏览器都是真代码；脚本在界面上真点了连接测试三档、真拉了模型目录。
供应商是本机 HTTP 上游加假 Key，所以真实调用档只走到费用说明和显式确认，没真花钱。
真跑并进账本的那条链路在 `apps/server/test/a5-settings.test.ts` 里，子进程是报告脚本，
它证明 NexusCore 的传递链路，不证明真实工具接受配置。真 MiniMax 目录是 A4 在同一天
拉的 11 个模型，见 `../a4-providers/`。

七家真账号登录这条线没跑。截图里订阅家的登录态和目录阻塞都是如实状态，
不是真登录后的样子。云端机器上七家都没装，所以实例卡普遍是「未安装 · 未验证」；
配置面照样能配，这正是要验的。

## 截图

- `01-instances-desktop.png` 实例页，七家逐家有组，没建实例的写清能配什么
- `02-instance-detail.png` 实例详情，完整配置面
- `03-connection-test.png` 连接测试三档各点一次之后
- `04-providers-catalog.png` 供应商页，界面拉完目录：拉回的三条和手填的一条都在，Key 只有末四位
- `05-accounts.png` 订阅账号与额度池
- `06-defaults.png` 全局默认，每项写清谁在读它
- `07-new-session.png` 新建会话引用实例
- `08-settings-mobile.png` 390px 手机宽度，横向溢出 0px

## 还没做的

受管配置的手动合并编辑器、实例环境变量的界面、超时和重试进适配器（A9）、
配置历史进备份的备份侧接线（C18）、替用户拉起系统终端（现在给带正确 env 的命令）。
每一项界面上都明说了，没拿摆设冒充。
