import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runAcceptanceCommand } from "../src/teams/acceptance.js";

/**
 * 验收命令超时必须有界。
 *
 * 以前 Windows 上超时只杀 cmd.exe 本身：shell 拉起的 node 还活着、还握着
 * stdout 管道，而 Node 的 'close' 要等管道全关才发，于是验收门陪一条
 * 挂死的命令等到天亮。POSIX 有进程组所以本机一直看不见——这条测试在
 * Linux 上用「自己分离出去、还握着管道的孙进程」复刻同一个形态：
 * 组杀够不着它，宽限掐管道那一步不做，这条就挂死。
 */
describe("验收命令超时有界", () => {
  it("命令挂死：超时判红并回来，不无限等", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nxc-accept-"));
    writeFileSync(join(dir, "hang.mjs"), "console.log('started');\nsetInterval(() => {}, 1000);\n");
    const started = Date.now();
    const outcome = await runAcceptanceCommand("node hang.mjs", dir, 600);
    assert.equal(outcome.timedOut, true);
    assert.match(outcome.output, /started/);
    assert.ok(Date.now() - started < 10_000, `超时收口花了 ${Date.now() - started}ms`);
  });

  it("分离的孙进程握着管道：宽限到了照样收口", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nxc-accept-"));
    // 孙进程 detached 且继承 stdout，自己 20 秒后退（测试不该等它，
    // 也不给机器留一个永远活着的东西）。
    writeFileSync(
      join(dir, "escape.mjs"),
      [
        'import { spawn } from "node:child_process";',
        "const kid = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'],",
        "  { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });",
        "kid.unref();",
        "console.log('escaped');",
        "setInterval(() => {}, 1000);",
        "",
      ].join("\n"),
    );
    const started = Date.now();
    const outcome = await runAcceptanceCommand("node escape.mjs", dir, 600);
    assert.equal(outcome.timedOut, true);
    assert.match(outcome.output, /escaped/);
    assert.ok(Date.now() - started < 12_000, `宽限收口花了 ${Date.now() - started}ms`);
  });

  it("正常命令不受影响：真退出码和输出都回来", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nxc-accept-"));
    writeFileSync(join(dir, "ok.mjs"), "console.log('fine');\nprocess.exit(3);\n");
    const outcome = await runAcceptanceCommand("node ok.mjs", dir, 30_000);
    assert.equal(outcome.timedOut, false);
    assert.equal(outcome.exitCode, 3);
    assert.match(outcome.output, /fine/);
  });
});
