/**
 * B7 程序验收门：成员说做完不算完。
 *
 * 以前轮次 exit 成功就是任务 succeeded，摘要还是模型文本截 2000 字——
 * 任务书明说这是「把成员口头完成当通过」。现在每次交付都过一道程序
 * 门，门分三档，档位由任务定义决定，不由成员决定：
 *
 * - 定义了验收检查：命令在隔离区真跑（真进程、真退出码、真输出），
 *   文件/产物程序真看，外加 diff 范围核对。一条不过就不过。
 * - 没定义检查的 work 任务：轻门。非空结论 + 范围核对 +（写了文件
 *   就得是隔离区里数得出来的）。空输出 exit 0 不算成功（B7-1）。
 * - exploration：同一种轻门，结论必须结构化提交或至少非空，
 *   探索不等于无门。默认严格度青柠还没拍（拍-B4），机制先这样，
 *   档位写在 docs/TEAM_B67.md 里等他改。
 *
 * 审查模型的意见不在这里——它只能参考，替代不了这里的结论。
 * 命令成本记时长进 task_acceptance_runs，本地命令不花 token，
 * 不为了「进账」伪造用量。
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { AcceptanceCheck } from "@nexuscore/contracts";
import type { Store } from "../db.js";
import { outOfScope } from "../isolation/scope.js";
import { killTree, markRealChild, type ChildLike } from "../adapters/common/process.js";

export interface AcceptanceRunRecord {
  id: string;
  check_kind: string;
  label: string;
  command: string | null;
  path: string | null;
  status: "passed" | "failed" | "error";
  exit_code: number | null;
  output_tail: string;
  duration_ms: number;
}

export interface GateResult {
  /** passed / failed（可返工）/ review（越界、空结果——要人裁决，不自动返工） */
  verdict: "passed" | "failed" | "review";
  tier: "checks" | "light";
  runs: AcceptanceRunRecord[];
  changed_files: string[];
  out_of_scope_files: string[];
  reason: string;
  checked_at: string;
  duration_ms: number;
}

const OUTPUT_CAP = 12_000;

function tail(text: string): string {
  return text.length > OUTPUT_CAP ? `…（前面截断，只留尾部）\n${text.slice(-OUTPUT_CAP)}` : text;
}

/**
 * 验收命令的子进程环境：只给跑构建/测试需要的，凭据类一律不带。
 * 命令本身是用户批准过的，但测试脚本可能读环境，没必要把
 * NexusCore 的钥匙摆在它面前。
 */
function scrubbedEnv(): Record<string, string> {
  const keep = [
    "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TZ",
    "TMPDIR", "TEMP", "TMP", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT",
    "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PROGRAMFILES", "PROGRAMFILES(X86)",
    "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS",
    "NODE_PATH", "COREPACK_HOME", "PNPM_HOME", "npm_config_cache",
    "CARGO_HOME", "RUSTUP_HOME", "GOPATH", "JAVA_HOME", "VIRTUAL_ENV",
  ];
  const env: Record<string, string> = {};
  for (const key of keep) {
    const value = process.env[key];
    if (typeof value === "string") env[key] = value;
  }
  env["CI"] = "1";
  env["NEXUSCORE_ACCEPTANCE"] = "1";
  return env;
}

export interface CommandOutcome {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  spawnError: string | null;
}

/**
 * 真跑一条命令。shell 是必要的（用户写的是 `pnpm test && ...`
 * 这种东西），所以安全边界在「谁批准了这条命令」上，不在参数数组上：
 * 主人面写下的、项目里记住的、或审批收件箱批过的才到得了这里。
 */
export function runAcceptanceCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
): Promise<CommandOutcome> {
  return new Promise((resolvePromise) => {
    let output = "";
    let timedOut = false;
    let settled = false;
    const done = (outcome: CommandOutcome): void => {
      if (settled) return;
      settled = true;
      resolvePromise(outcome);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, {
        cwd,
        shell: true,
        env: scrubbedEnv(),
        windowsHide: true,
        // 自己成组，超时能把测试拉起的子进程一起收掉。Windows 没进程组，
        // 那边靠 killTree 的 taskkill /T —— 以前这里退回单杀 cmd.exe，
        // shell 拉起的 node 还握着管道，'close' 永远不来。
        detached: process.platform !== "win32",
      });
    } catch (error) {
      done({ exitCode: null, output: "", timedOut: false, spawnError: error instanceof Error ? error.message : String(error) });
      return;
    }
    const collect = (chunk: Buffer): void => {
      output += chunk.toString("utf8");
      // 边收边截：测试刷屏不许把内存吃光，证据留尾部就够判案。
      if (output.length > OUTPUT_CAP * 3) output = output.slice(-OUTPUT_CAP * 2);
    };
    markRealChild(child);
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    let grace: ReturnType<typeof setTimeout> | null = null;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child as unknown as ChildLike, process.platform);
      // 整树杀也不是万无一失：命令自己分离出去的孙进程不在组里、
      // taskkill 也可能扑空，而它只要还握着 stdout，'close' 就不来。
      // 宽限到了就掐掉我们这头的管道并按超时收口——验收门必须有界，
      // 不能陪一条挂死的命令等到天亮（CI 的 Windows job 就是这么耗满的嫌疑之一）。
      grace = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        done({ exitCode: null, output, timedOut, spawnError: null });
      }, 3_000);
    }, timeoutMs);
    const clearTimers = (): void => {
      clearTimeout(timer);
      if (grace !== null) clearTimeout(grace);
    };
    child.on("error", (error) => {
      clearTimers();
      done({ exitCode: null, output, timedOut, spawnError: error.message });
    });
    child.on("close", (code) => {
      clearTimers();
      done({ exitCode: code, output, timedOut, spawnError: null });
    });
  });
}

function insidePath(root: string, rel: string): string | null {
  const abs = resolve(root, rel);
  const base = resolve(root);
  if (abs !== base && !abs.startsWith(base + sep)) return null;
  return abs;
}

export interface GateInput {
  store: Store;
  teamId: string;
  taskId: string;
  attemptId: string | null;
  isolationId: string | null;
  /** 验收在哪儿跑：隔离区优先；没隔离区的讨论任务给 null。 */
  cwd: string | null;
  checks: AcceptanceCheck[];
  taskKind: string;
  effectiveScope: string[] | null;
  changedFiles: string[];
  /** 成员结构化提交的摘要（没有就是 null），和轮次文本。 */
  submittedSummary: string | null;
  modelText: string;
  now?: () => string;
  defaultCommandTimeoutMs?: number;
}

export async function runAcceptanceGate(input: GateInput): Promise<GateResult> {
  const now = input.now ?? (() => new Date().toISOString());
  const startedAt = Date.now();
  const runs: AcceptanceRunRecord[] = [];
  const record = (run: Omit<AcceptanceRunRecord, "id">): AcceptanceRunRecord => {
    const full: AcceptanceRunRecord = { id: randomUUID(), ...run, output_tail: tail(run.output_tail) };
    runs.push(full);
    input.store.db
      .prepare(
        `INSERT INTO task_acceptance_runs
           (id, team_id, task_id, attempt_id, isolation_id, check_kind, label, command, path,
            status, exit_code, output_tail, duration_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        full.id, input.teamId, input.taskId, input.attemptId, input.isolationId,
        full.check_kind, full.label, full.command, full.path, full.status,
        full.exit_code, full.output_tail, full.duration_ms, now(),
      );
    return full;
  };

  const outFiles = outOfScope(input.effectiveScope, input.changedFiles);
  const tier: GateResult["tier"] = input.checks.length > 0 ? "checks" : "light";
  const finish = (verdict: GateResult["verdict"], reason: string): GateResult => ({
    verdict, tier, runs, changed_files: input.changedFiles,
    out_of_scope_files: outFiles, reason, checked_at: now(),
    duration_ms: Date.now() - startedAt,
  });

  // 1. diff 范围先判。越界不自动返工也不部分合并——成员写了不该写的
  //    地方，这是要人看的事（任务书：越界进 review）。
  if (outFiles.length > 0) {
    const readOnly = input.effectiveScope !== null && input.effectiveScope.length === 0;
    record({
      check_kind: "diff_scope",
      label: readOnly ? "只读快照没被写过" : "变更在可写范围内",
      command: null, path: null, status: "failed", exit_code: null,
      output_tail: readOnly
        ? `只读任务在快照里改了这些文件：\n${outFiles.join("\n")}`
        : `范围外变更（生效范围 ${input.effectiveScope?.join("、")}）：\n${outFiles.join("\n")}`,
      duration_ms: 0,
    });
    return finish("review", readOnly
      ? `只读任务写了快照（${outFiles.join("、")}），主工作区没受影响，等裁决`
      : `变更越界：${outFiles.join("、")} 不在可写范围内，整单没合并，等裁决`);
  }
  if (input.changedFiles.length > 0 || input.effectiveScope !== null) {
    record({
      check_kind: "diff_scope", label: "变更在可写范围内", command: null, path: null,
      status: "passed", exit_code: null,
      output_tail: input.changedFiles.length === 0 ? "没有文件变更" : input.changedFiles.join("\n"),
      duration_ms: 0,
    });
  }

  // 2. 空结果（B7-1）。结构化提交和轮次文本都空，exit 0 也不是成功。
  const conclusion = (input.submittedSummary ?? "").trim() || input.modelText.trim();
  if (conclusion === "") {
    record({
      check_kind: "non_empty_result", label: "有非空结论", command: null, path: null,
      status: "failed", exit_code: null,
      output_tail: "成员这一轮没有结构化提交，也没有输出任何文本。",
      duration_ms: 0,
    });
    return finish("review", "成员空输出但轮次正常结束，不算完成，等裁决");
  }

  // 3. 定义好的检查逐条真跑。全跑完再判——返工证据一次给全，
  //    别让成员修一条回来发现还有一条。
  let failed = 0;
  for (const check of input.checks) {
    const t0 = Date.now();
    if (check.kind === "command") {
      if (input.cwd === null || !existsSync(input.cwd)) {
        failed += 1;
        record({
          check_kind: "command", label: check.label ?? check.command, command: check.command,
          path: null, status: "error", exit_code: null,
          output_tail: "没有可跑命令的工作区（团队没选项目目录，或隔离区已经没了）。",
          duration_ms: 0,
        });
        continue;
      }
      const timeoutMs = (check.timeout_seconds ?? 0) * 1000 || (input.defaultCommandTimeoutMs ?? 600_000);
      const outcome = await runAcceptanceCommand(check.command, input.cwd, timeoutMs);
      const passed = outcome.exitCode === 0 && !outcome.timedOut && outcome.spawnError === null;
      if (!passed) failed += 1;
      record({
        check_kind: "command", label: check.label ?? check.command, command: check.command,
        path: null,
        status: passed ? "passed" : outcome.spawnError !== null ? "error" : "failed",
        exit_code: outcome.exitCode,
        output_tail:
          (outcome.timedOut ? `超时（${Math.round(timeoutMs / 1000)}s）被杀。\n` : "") +
          (outcome.spawnError !== null ? `命令没跑起来：${outcome.spawnError}\n` : "") +
          (outcome.output.trim() === "" ? "（命令没有输出）" : outcome.output),
        duration_ms: Date.now() - t0,
      });
      continue;
    }
    // file_exists / artifact
    const abs = input.cwd === null ? null : insidePath(input.cwd, check.path);
    const exists = abs !== null && existsSync(abs);
    const size = exists ? (() => { try { return statSync(abs as string).size; } catch { return 0; } })() : 0;
    const isArtifact = check.kind === "artifact";
    const changed = input.changedFiles.includes(check.path.replaceAll("\\", "/"));
    const passed = exists && (!isArtifact || (size > 0 && changed));
    if (!passed) failed += 1;
    record({
      check_kind: check.kind,
      label: check.label ?? (isArtifact ? `产物 ${check.path}` : `文件 ${check.path}`),
      command: null, path: check.path, status: passed ? "passed" : "failed", exit_code: null,
      output_tail: !exists
        ? `${check.path} 不存在`
        : isArtifact && size === 0
          ? `${check.path} 是空文件`
          : isArtifact && !changed
            ? `${check.path} 存在，但不是这次任务改出来的（不在程序变更清单里）`
            : `${check.path} 存在，${size} 字节${isArtifact ? "，在变更清单里" : ""}`,
      duration_ms: Date.now() - t0,
    });
  }

  if (failed > 0) {
    const names = runs.filter((r) => r.status !== "passed").map((r) => r.label);
    return finish("failed", `验收没过：${names.join("；")}`);
  }
  return finish("passed", tier === "checks"
    ? `程序验收全过（${runs.length} 条）`
    : input.taskKind === "exploration"
      ? "探索性任务轻门通过（非空结论+范围核对；没定义程序检查）"
      : "轻门通过（非空结论+范围核对；这个任务没定义程序检查，口头结论没被命令验过）");
}

/** 返工提示词里的失败证据：真输出原样给，成员不用猜哪儿红了。 */
export function gateEvidenceLines(gate: GateResult): string[] {
  const lines: string[] = [`验收结论：${gate.reason}`];
  for (const run of gate.runs) {
    lines.push(
      `- [${run.status === "passed" ? "过" : "没过"}] ${run.label}` +
        (run.command ? `（命令 \`${run.command}\`${run.exit_code !== null ? `，退出码 ${run.exit_code}` : ""}）` : ""),
    );
    if (run.status !== "passed" && run.output_tail.trim() !== "") {
      lines.push("```", run.output_tail.slice(-4000), "```");
    }
  }
  return lines;
}

export function listAcceptanceRuns(store: Store, taskId: string): Array<Record<string, unknown>> {
  return store.db
    .prepare("SELECT * FROM task_acceptance_runs WHERE task_id = ? ORDER BY created_at ASC, rowid ASC")
    .all(taskId) as unknown as Array<Record<string, unknown>>;
}
