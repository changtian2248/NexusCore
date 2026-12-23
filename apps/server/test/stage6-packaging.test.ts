/**
 * 第六阶段打包线回归：忙着的服务端不许被判死、构建信息如实、旧产物拒绝。
 *
 * 第一条是 2026-12-21 Windows 打包 CI 真撞出来的：服务端同步重活堵住
 * 事件循环，CLI 一次 2.5 秒健康探测没回就判定没服务端、自己拉一个，
 * 新进程撞单实例锁退出，CLI 把「已经有一个在跑」当失败报给用户。
 * 这里用一个故意慢回 health 的真 HTTP 服务复现同一形态。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { readBuildInfo } from "../src/build-info.js";
import { connect, probeExistingServer } from "../src/cli/client.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("stage6 打包：忙着的服务端、构建信息、旧产物", () => {
  it("health 慢回好几秒、pid 还活着时，CLI 接上已有服务端而不是另拉一个", async () => {
    let healthHits = 0;
    const server = createServer((request, response) => {
      if (request.url === "/api/v1/health") {
        healthHits += 1;
        // 前两轮探测都拖过 CLI 的单次超时（2.5s），第三轮才正常回——
        // 同步重活堵事件循环就是这个形态。
        const delay = healthHits <= 2 ? 3_000 : 0;
        setTimeout(() => {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ status: "ok" }));
        }, delay);
        return;
      }
      response.writeHead(404).end();
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    assert.ok(address !== null && typeof address === "object");
    const dataDir = tempDir("nxc-busy-server-");
    mkdirSync(join(dataDir, "runtime"), { recursive: true });
    writeFileSync(
      join(dataDir, "runtime", "server.json"),
      JSON.stringify({
        host: "127.0.0.1",
        port: address.port,
        token: "test-token",
        pid: process.pid,
        started_at: new Date().toISOString(),
      }),
    );
    try {
      const connection = await connect({
        dataDir,
        noStart: false,
        locale: "zh-CN",
        announce: false,
        timeoutMs: 10_000,
      });
      assert.equal(connection.startedByUs, false, "接上的必须是已有服务端");
      assert.equal(connection.runtime?.port, address.port);
      assert.ok(healthHits >= 3, `探测应该重试过，实际 ${healthHits} 次`);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
  });

  it("pid 已死的 server.json 立刻放弃，不干等", async () => {
    const started = Date.now();
    const alive = await probeExistingServer(
      { host: "127.0.0.1", port: 1, token: "x", pid: 999_999_999, started_at: "" },
      20_000,
    );
    assert.equal(alive, false);
    assert.ok(Date.now() - started < 2_000, "死了就该马上回来");
  });

  it("构建信息：有文件就如实读，没有就是 null 不编 commit", () => {
    const dir = tempDir("nxc-build-info-");
    const file = join(dir, "build-info.json");
    writeFileSync(file, JSON.stringify({
      version: "0.1.0", commit: "abc1234", dirty: false,
      built_at: "2026-12-21T00:00:00.000Z", platform: "linux-x64",
      toolchain: { node: "v24.24.0", bad: 3 },
    }));
    const info = readBuildInfo({ NEXUSCORE_BUILD_INFO: file });
    assert.equal(info?.commit, "abc1234");
    assert.deepEqual(info?.toolchain, { node: "v24.24.0" });
    assert.equal(readBuildInfo({ NEXUSCORE_BUILD_INFO: join(dir, "nope.json") }), null);
    writeFileSync(file, "not json");
    assert.equal(readBuildInfo({ NEXUSCORE_BUILD_INFO: file }), null);
  });

  it("build-info.mjs：没章拒绝，盖了章验得过，源码动了就拒绝", () => {
    const script = join(REPO, "scripts", "package", "build-info.mjs");
    const out = tempDir("nxc-stamp-");
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [script, ...args], { encoding: "utf8", cwd: REPO });

    const unstamped = run("verify-stamp", out);
    assert.equal(unstamped.status, 1);
    assert.match(unstamped.stderr, /没有构建章/);

    assert.equal(run("stamp", out).status, 0);
    assert.equal(run("verify-stamp", out).status, 0);

    // 把章改成另一个 commit，模拟「旧产物配新源码」。
    const stampFile = join(out, ".nexuscore-build-stamp.json");
    const stamp = JSON.parse(readFileSync(stampFile, "utf8")) as Record<string, unknown>;
    writeFileSync(stampFile, JSON.stringify({ ...stamp, commit: "0".repeat(40), fingerprint: "f".repeat(64) }));
    const stale = run("verify-stamp", out);
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /对不上/);

    const version = run("version");
    assert.equal(version.stdout.trim(), JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")).version);
  });

  it("NSIS 卸载默认保留数据，deb maintainer scripts 在，files 白名单挡源码", () => {
    const nsi = readFileSync(join(REPO, "packaging", "windows", "nexuscore.nsi"), "utf8");
    assert.match(nsi, /MB_YESNO\|MB_DEFBUTTON2/, "卸载弹窗默认按钮必须是「否」");
    assert.doesNotMatch(nsi, /推荐，卸载更干净/, "不许再推荐删数据");
    assert.match(nsi, /NxcCheckRunning/, "正在运行要先停下");
    for (const script of ["postinst", "prerm", "postrm"]) {
      const text = readFileSync(join(REPO, "packaging", "linux", "debian", script), "utf8");
      assert.match(text, /^#!\/bin\/sh/);
    }
    for (const pkg of ["apps/server/package.json", "packages/contracts/package.json"]) {
      assert.deepEqual(JSON.parse(readFileSync(join(REPO, pkg), "utf8")).files, ["dist"], pkg);
    }
    assert.match(readFileSync(join(REPO, ".gitattributes"), "utf8"), /\*\.sh text eol=lf/);
  });

  it("macOS CLI shim 通过 install-cli.sh 软链调用时解析真实 .app 路径（兼容无 readlink -f）", () => {
    const shimSrc = readFileSync(join(REPO, "packaging", "macos", "nexuscore"), "utf8");
    assert.match(shimSrc, /^#!\/bin\/sh\n/);
    assert.doesNotMatch(shimSrc, /\r/);
    assert.doesNotMatch(shimSrc, /readlink\s+-f\b/, "macOS 12.0–12.2 的 BSD readlink 不支持 -f");
    assert.match(shimSrc, /readlink\b/);
    if (process.platform === "win32") return;

    const root = tempDir("nxc-macos-shim-");
    try {
      const appDir = join(root, "mount dir", "NexusCore.app", "Contents", "Resources");
      const binInApp = join(appDir, "bin");
      const nodeDir = join(appDir, "node");
      const cliDir = join(appDir, "app", "runtime", "dist", "cli");
      mkdirSync(binInApp, { recursive: true });
      mkdirSync(nodeDir, { recursive: true });
      mkdirSync(cliDir, { recursive: true });

      const shimDst = join(binInApp, "nexuscore");
      const installDst = join(appDir, "install-cli.sh");
      copyFileSync(join(REPO, "packaging", "macos", "nexuscore"), shimDst);
      copyFileSync(join(REPO, "packaging", "macos", "install-cli.sh"), installDst);
      chmodSync(shimDst, 0o755);
      chmodSync(installDst, 0o755);

      const cliEntry = join(cliDir, "main.js");
      writeFileSync(cliEntry, "// stub cli entry\n");

      const fakeNode = join(nodeDir, "node");
      writeFileSync(
        fakeNode,
        [
          "#!/bin/sh",
          "printf 'RES_NODE=%s\\n' \"$0\"",
          "printf 'SCRIPT=%s\\n' \"$1\"",
          "printf 'NODE_EXE=%s\\n' \"${NEXUSCORE_NODE_EXE:-}\"",
          "printf 'DATA_DIR=%s\\n' \"${NEXUSCORE_DATA_DIR:-}\"",
          "shift",
          "for arg in \"$@\"; do printf 'ARG=%s\\n' \"$arg\"; done",
          "",
        ].join("\n"),
      );
      chmodSync(fakeNode, 0o755);

      const installBin = join(root, "bin dir");
      const fakeHome = join(root, "clean home");
      mkdirSync(fakeHome, { recursive: true });
      const cleanEnv: NodeJS.ProcessEnv = {
        PATH: process.env["PATH"] ?? "/usr/bin:/bin",
        HOME: fakeHome,
      };

      const installRes = spawnSync("sh", [installDst], {
        env: { ...cleanEnv, NEXUSCORE_CLI_INSTALL_DIR: installBin },
        encoding: "utf8",
      });
      assert.equal(installRes.status, 0, installRes.stderr);

      const expectedRes = realpathSync(appDir);
      const expectedLines = [
        `RES_NODE=${join(expectedRes, "node", "node")}`,
        `SCRIPT=${join(expectedRes, "app", "runtime", "dist", "cli", "main.js")}`,
        `NODE_EXE=${join(expectedRes, "node", "node")}`,
        `DATA_DIR=${join(fakeHome, ".nexuscore")}`,
        "ARG=session",
        "ARG=clean install",
      ].join("\n") + "\n";

      // 1. 直接调用
      const direct = spawnSync(shimDst, ["session", "clean install"], { env: cleanEnv, encoding: "utf8" });
      assert.equal(direct.status, 0, direct.stderr);
      assert.equal(direct.stdout, expectedLines);

      // 2. install-cli.sh 创建的绝对软链（复现 CI Step 12）
      const installed = join(installBin, "nexuscore");
      const viaInstall = spawnSync(installed, ["session", "clean install"], { env: cleanEnv, encoding: "utf8" });
      assert.equal(viaInstall.status, 0, viaInstall.stderr);
      assert.equal(viaInstall.stdout, expectedLines);

      // 3. 相对软链 + CDPATH 污染
      const relDir = join(root, "rel bin");
      mkdirSync(relDir, { recursive: true });
      const relLink = join(relDir, "nexuscore");
      symlinkSync(relative(relDir, shimDst), relLink);
      const viaRel = spawnSync(relLink, ["session", "clean install"], {
        env: { ...cleanEnv, CDPATH: root },
        encoding: "utf8",
      });
      assert.equal(viaRel.status, 0, viaRel.stderr);
      assert.equal(viaRel.stdout, expectedLines);

      // 4. 多级软链
      const chainLink = join(relDir, "nexuscore-chain");
      symlinkSync(installed, chainLink);
      const viaChain = spawnSync(chainLink, ["session", "clean install"], { env: cleanEnv, encoding: "utf8" });
      assert.equal(viaChain.status, 0, viaChain.stderr);
      assert.equal(viaChain.stdout, expectedLines);

      // 5. NEXUSCORE_APP_DIR 显式覆盖
      const overrideDir = join(root, "override res");
      const overrideNodeDir = join(overrideDir, "node");
      mkdirSync(overrideNodeDir, { recursive: true });
      const overrideNode = join(overrideNodeDir, "node");
      writeFileSync(overrideNode, "#!/bin/sh\nprintf 'OVERRIDE=%s\\n' \"$1\"\n");
      chmodSync(overrideNode, 0o755);
      const viaOverride = spawnSync(installed, ["version"], {
        env: { ...cleanEnv, NEXUSCORE_APP_DIR: overrideDir },
        encoding: "utf8",
      });
      assert.equal(viaOverride.status, 0, viaOverride.stderr);
      assert.equal(viaOverride.stdout, `OVERRIDE=${join(overrideDir, "app", "runtime", "dist", "cli", "main.js")}\n`);

      // 6. 软链跳数超限（防御性上限）必须报错退出，不得死循环
      const fakeReadlinkBin = join(root, "fake-readlink-bin");
      mkdirSync(fakeReadlinkBin, { recursive: true });
      const fakeReadlink = join(fakeReadlinkBin, "readlink");
      // 始终回指自身软链路径，绕过内核 ELOOP，真实触发脚本内的 HOPS > 40 保护。
      writeFileSync(fakeReadlink, `#!/bin/sh\nprintf '%s\\n' "${installed}"\n`);
      chmodSync(fakeReadlink, 0o755);
      const loopExec = spawnSync(installed, ["version"], {
        env: { ...cleanEnv, PATH: `${fakeReadlinkBin}:${cleanEnv["PATH"] ?? ""}` },
        encoding: "utf8",
        timeout: 5_000,
      });
      assert.equal(loopExec.status, 1);
      assert.equal(loopExec.signal, null);
      assert.match(loopExec.stderr, /too many symlink levels/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
