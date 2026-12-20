# 安全 / Security

NexusCore 在本地跑，但它握着的东西不轻：供应商凭据、会话和记忆、能执行
命令的工具桥。所以安全问题请私下报，别开公开 issue。

**怎么报**：用 GitHub 的 private vulnerability reporting（仓库 Security 页
→ Report a vulnerability）。写清版本和构建 commit（`nexuscore version --json`
或界面关于页）、平台、复现步骤，以及你认为能拿到什么。请不要附真实凭据、
真实数据目录或别人的会话内容；用临时数据目录和假凭据复现。

**边界先说清**，免得白忙：

- 服务端只听回环地址，远程模式已经删了。把端口自己转发到公网不在支持范围内。
- 同一个操作系统用户下的进程没有系统级沙箱隔离；执行器能碰什么，靠审批、
  作用域和隔离工作区管，这层被绕过是真漏洞，欢迎报。
- 安装包未签名，SHA256 在发布文件旁边。签名缺失是已知状态，不是漏洞报告。

收到后会先确认、再修、再在 CHANGELOG 里记。修之前不会公开细节。

---

NexusCore runs locally, but it holds provider credentials, sessions, memory,
and a tool bridge that can run commands, so please report security issues
privately through GitHub's private vulnerability reporting instead of a
public issue. Include the version and build commit (`nexuscore version
--json`), your platform, and reproduction steps with a temporary data
directory and fake credentials — never real ones. The server listens on
loopback only and remote mode is gone; bypasses of approvals, scopes, or
workspace isolation are real vulnerabilities and very welcome. Unsigned
packages are a known state, with SHA256 sums shipped alongside.
