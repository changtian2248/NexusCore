/**
 * 8.3：高风险能力（file_view / clean_profile）真实 Linux bubblewrap 进程级隔离测试。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createApp } from "../src/app.js";
import {
  probeProcessSandbox,
  resetProcessSandboxCache,
  runInProcessSandbox,
  verifyHighRiskSandbox,
} from "../src/isolation/process-sandbox.js";

const NAMESPACE_PERMISSION_DENIED_RE =
  /(?:Failed RTM_NEWADDR|Creating new namespace failed|No permissions to create new namespace|setting up uid map|user namespace|unshare).*?(?:Operation not permitted|Permission denied|EPERM|EACCES|disabled)/i;

/**
 * 仅识别「宿主未装 bwrap 或内核/容器禁止创建隔离 namespace」的环境限制；
 * bwrap 参数错误、未知选项或非权限类失败绝不归入此类，仍须红灯。
 */
function isHostSandboxEnvUnavailable(probe: {
  supported: boolean;
  executable: string | null;
  reason: string;
}): boolean {
  if (probe.supported) return false;
  if (probe.executable === null) return true;
  return NAMESPACE_PERMISSION_DENIED_RE.test(probe.reason);
}

describe("8.3 真实进程级隔离（bubblewrap）", () => {
  it("环境限制判定仅放行 bwrap 缺失或 namespace 权限被拒，不吞参数/执行回归", () => {
    assert.equal(
      isHostSandboxEnvUnavailable({ supported: true, executable: "/usr/bin/bwrap", reason: "ok" }),
      false,
    );
    assert.equal(
      isHostSandboxEnvUnavailable({ supported: false, executable: null, reason: "未检测到 bwrap" }),
      true,
    );
    assert.equal(
      isHostSandboxEnvUnavailable({
        supported: false,
        executable: "/usr/bin/bwrap",
        reason: "bwrap 存在但无法创建隔离 namespace：loopback: Failed RTM_NEWADDR: Operation not permitted",
      }),
      true,
    );
    assert.equal(
      isHostSandboxEnvUnavailable({
        supported: false,
        executable: "/usr/bin/bwrap",
        reason: "bwrap 存在但无法创建隔离 namespace：bwrap: Unknown option --bad",
      }),
      false,
    );
    assert.equal(
      isHostSandboxEnvUnavailable({
        supported: false,
        executable: "/usr/bin/bwrap",
        reason: "bwrap 存在但无法创建隔离 namespace：execvp /bin/sh: No such file or directory",
      }),
      false,
    );
  });

  it("探测能力并跑真实内核金丝雀（file_view / clean_profile / network）", {
    skip: process.platform !== "linux" ? "Linux bubblewrap 专属；Windows/macOS 未实现" : false,
  }, (t) => {
    resetProcessSandboxCache();
    const probe = probeProcessSandbox(true);
    // 选诚实 skip 而非伪装支持或放宽 --unshare-net：仅在 bwrap 缺失或宿主内核/容器
    // 明确禁止创建隔离 namespace 时跳过；先断言产品侧如实报不可用，再诚实 skip。
    // 其他任何失败（参数错误、绑定异常等）仍红灯。
    if (isHostSandboxEnvUnavailable(probe)) {
      assert.equal(probe.backend, "none");
      assert.equal(probe.capabilities.file_view_isolation, false);
      assert.equal(probe.capabilities.clean_profile_isolation, false);
      assert.equal(probe.capabilities.network_isolation, false);
      assert.equal(probe.capabilities.pid_isolation, false);
      t.skip(
        probe.executable === null
          ? `未检测到 bwrap（bubblewrap），跳过真实内核金丝雀：${probe.reason}`
          : `宿主 bwrap 存在但环境禁止创建隔离 namespace，跳过真实内核金丝雀：${probe.reason}`,
      );
      return;
    }
    assert.equal(probe.supported, true, `预期当前 Linux 支持 bwrap，实测：${probe.reason}`);
    assert.equal(probe.backend, "bubblewrap");
    assert.equal(probe.capabilities.file_view_isolation, true);
    assert.equal(probe.capabilities.clean_profile_isolation, true);

    const hostData = mkdtempSync(join(tmpdir(), "nxc-s83-hostdata-"));
    const ws = mkdtempSync(join(tmpdir(), "nxc-s83-ws-"));
    try {
      writeFileSync(join(hostData, "secret.key"), "DO_NOT_READ", "utf8");
      writeFileSync(join(ws, "hello.txt"), "safe", "utf8");

      const canary = verifyHighRiskSandbox(hostData);
      assert.equal(canary.verified, true, JSON.stringify(canary));
      assert.equal(canary.file_view.status, "passed");
      assert.equal(canary.clean_profile.status, "passed");
      assert.equal(canary.network.status, "passed");

      // 直接验证只读工作区可见 hello.txt 但无法读 hostData 且无法写工作区
      const res = runInProcessSandbox(
        "/bin/sh",
        ["-c", `cat /workspace/hello.txt; if [ -e '${join(hostData, "secret.key")}' ]; then exit 9; fi; if echo bad > /workspace/evil.txt 2>/dev/null; then exit 8; fi`],
        { workspaceDir: ws, writableWorkspace: false, allowNetwork: false },
      );
      assert.equal(res.ok, true, `sandbox run failed: ${res.stderr} status=${res.status}`);
      assert.equal(res.stdout.trim(), "safe");
      assert.equal(res.cleanProfileTempRemoved, true);
    } finally {
      rmSync(hostData, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("HTTP 安全路由暴露 sandbox 探测与 verify 金丝雀；无凭据 401", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nxc-s83-http-"));
    const token = "owner-token-83";
    const app = await createApp(
      { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: token },
      undefined,
      { missions: { startWorker: false } },
    );
    try {
      const url = app.server.url;
      assert.equal((await fetch(`${url}/api/v1/security/sandbox`)).status, 401);

      const probeRes = await fetch(`${url}/api/v1/security/sandbox`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(probeRes.status, 200);
      const probe = (await probeRes.json()) as {
        supported: boolean;
        backend: string;
        executable: string | null;
        reason: string;
        capabilities: {
          file_view_isolation: boolean;
          clean_profile_isolation: boolean;
          network_isolation: boolean;
          pid_isolation: boolean;
        };
      };
      if (process.platform === "linux" && isHostSandboxEnvUnavailable(probe)) {
        assert.equal(probe.supported, false);
        assert.equal(probe.backend, "none");
        assert.equal(probe.capabilities.file_view_isolation, false);
        assert.equal(probe.capabilities.clean_profile_isolation, false);
        assert.equal(probe.capabilities.network_isolation, false);
        assert.equal(probe.capabilities.pid_isolation, false);
      } else {
        assert.equal(probe.backend, process.platform === "linux" ? "bubblewrap" : "none");
      }

      const verifyRes = await fetch(`${url}/api/v1/security/sandbox/verify`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(verifyRes.status, 200);
      const report = (await verifyRes.json()) as {
        verified: boolean;
        file_view: { status: string };
        clean_profile: { status: string };
        network: { status: string };
      };
      if (process.platform === "linux" && probe.supported) {
        assert.equal(report.verified, true);
        assert.equal(report.file_view.status, "passed");
        assert.equal(report.clean_profile.status, "passed");
        assert.equal(report.network.status, "passed");
      } else {
        assert.equal(report.verified, false);
        assert.equal(report.file_view.status, "unverified");
        assert.equal(report.clean_profile.status, "unverified");
        assert.equal(report.network.status, "unverified");
      }
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
