# 小浣熊工单报告：CT0-BE-01a

- 状态：✅ 成功
- 开始时间：2026/12/19 11:41:09
- 耗时：421.5s
- stopReason：end_turn
- SessionId：01a28c63-b2be-7cdf-b854-5f072bb82109
- 模型：小浣熊 ACP 默认模型（sn-minimax-m4-p，MiniMax M4）
- 工单文件：docs/workorders/CT0-BE-01a.md（6499 字符）
- 完整日志：logs/raccoon/CT0-BE-01a.log
- 工具调用记录：137 条；权限放行：0，拒绝：1，合计：1

## 工具调用摘要

- tool
- tool
- tool
- 🔧 search_files(limit=100, path='C:\\chang_tian_\\NexusCore')
- 🔧 search_files(limit=50, path='C:\\chang_tian_\\NexusCore\\docs')
- tool [completed]
- tool [completed]
- tool
- tool
- 🔧 bash(command='Get-ChildItem -Recurse -File -Path "packages\\con)
- tool [completed]
- 🔧 bash(command='(Get-Item docs\\CT0_SPEC.md).Length; (Get-Content)
- tool [completed]
- tool
- tool
- 🔧 read_file(path='C:\\chang_tian_\\NexusCore\\docs\\CT0_SPEC.md')
- tool [completed]
- tool
- tool
- 🔧 read_file(path='C:\\chang_tian_\\NexusCore\\packages\\contracts\\)
- tool [completed]
- 🔧 read_file(path='C:\\chang_tian_\\NexusCore\\packages\\contracts\\)
- tool [completed]
- 🔧 read_file(path='C:\\chang_tian_\\NexusCore\\packages\\contracts\\)
- tool [completed]
- 🔧 read_file(path='C:\\chang_tian_\\NexusCore\\packages\\contracts\\)
- tool [completed]
- tool
- tool
- 🔧 read_file(path='C:\\chang_tian_\\NexusCore\\packages\\contracts\\)
- tool [completed]
- 🔧 read_file(path='C:\\chang_tian_\\NexusCore\\packages\\contracts\\)
- tool [completed]
- 🔧 read_file(path='C:\\chang_tian_\\NexusCore\\packages\\contracts\\)
- tool [completed]
- 🔧 read_file(path='C:\\chang_tian_\\NexusCore\\packages\\contracts\\)
- tool [completed]
- tool
- tool
- 🔧 read_file(path='C:\\chang_tian_\\NexusCore\\tsconfig.base.json')
- tool [completed]
- 🔧 read_file(path='C:\\chang_tian_\\NexusCore\\packages\\contracts\\)
- tool [completed]
- 🔧 read_file(path='C:\\chang_tian_\\NexusCore\\packages\\contracts\\)
- tool [completed]
- tool
- tool
- 🔧 write_file(content='/**\n * CT 预设与策略常量（CT0_SPEC §2）。\n * 只放常量与类型；策略配置, path='C:\\chang_tian_\\NexusCore\\packages\\contracts\\)
- tool [completed]
- tool
- 🔧 write_file(content='/**\n * CT 循环与调度契约（CT0_SPEC §3.3）。\n * `wakePolic, path='C:\\chang_tian_\\NexusCore\\packages\\contracts\\)
- tool [completed]
- tool
- 🔧 write_file(content='/**\n * CT 决策契约（CT0_SPEC §3.5）。\n * 不 import `pol, path='C:\\chang_tian_\\NexusCore\\packages\\contracts\\)
- tool [completed]
- tool
- tool
- tool
- 🔧 write_file(content='/**\n * CT 使命契约（CT0_SPEC §3.1）。\n * `wake_policy`, path='C:\\chang_tian_\\NexusCore\\packages\\contracts\\)
- tool [completed]
- tool
- 🔧 write_file(content='/**\n * CT Agent 契约（CT0_SPEC §3.2）。\n */\nimport , path='C:\\chang_tian_\\NexusCore\\packages\\contracts\\)
- tool [completed]
- tool
- 🔧 write_file(content='/**\n * CT 策略契约（CT0_SPEC §2.4 / §3.4）。\n * 从 `dec, path='C:\\chang_tian_\\NexusCore\\packages\\contracts\\)
- tool [completed]
- tool
- tool
- tool
- 🔧 write_file(content='/**\n * CT 使命事件契约（CT0_SPEC §3.9）。\n * 本阶段不改 `even, path='C:\\chang_tian_\\NexusCore\\packages\\contracts\\)
- tool [completed]
- tool
- 🔧 write_file(content='/**\n * CT Runtime 契约（CT0_SPEC §3.10）。\n */\nimpo, path='C:\\chang_tian_\\NexusCore\\packages\\contracts\\)
- tool [completed]
- tool
- tool
- tool
- 🔧 edit_file(new_str='  "BUDGET",\n  "ISOLATION",\n  "MISSION",\n  "CYC, old_str='  "BUDGET",\n  "ISOLATION",\n] as const;')
- tool [completed]
- tool
- 🔧 edit_file(new_str='  ISOLATION_FAILED: "NXC-ISOLATION-FAILED",\n  //, old_str='  ISOLATION_FAILED: "NXC-ISOLATION-FAILED",\n} as)
- tool [completed]
- tool
- 🔧 edit_file(new_str='  [ERROR_CODES.ISOLATION_FAILED]: 502,\n  // CT0 , old_str='  [ERROR_CODES.ISOLATION_FAILED]: 502,\n};')
- tool [completed]
- tool
- tool
- tool
- 🔧 edit_file(new_str='  ReassignTeamTaskBody,\n  TeamPolicy,\n  PatchTe, old_str='  ReassignTeamTaskBody,\n  TeamPolicy,\n  PatchTe)
- tool [completed]
- tool
- tool
- tool
- 🔧 write_file(content='import assert from "node:assert/strict";\nimport , path='C:\\chang_tian_\\NexusCore\\packages\\contracts\\)
- tool [completed]
- tool
- tool
- tool
- 🔧 bash(command='pnpm --filter @nexuscore/contracts test 2>&1 | Se, timeout=600)
- tool [failed]
- tool
- tool
- 🔧 bash(command='pnpm.cmd --filter @nexuscore/contracts test 2>&1 , timeout=900)
- tool [failed]
- tool
- tool
- 🔧 edit_file(new_str='      assert.equal(ERROR_CODES[key], code);\n    , old_str='      assert.equal(ERROR_CODES[key], code);\n    )
- tool [completed]
- tool
- tool
- tool
- 🔧 bash(command='pnpm.cmd --filter @nexuscore/contracts test 2>&1 , timeout=900)
- tool [failed]
- tool
- tool
- 🔧 bash(command='$out = & pnpm.cmd --filter @nexuscore/contracts t, timeout=900)
- tool [failed]
- tool
- tool
- 🔧 bash(command='pnpm.cmd --filter @nexuscore/contracts test', timeout=900)
- tool [completed]
- tool
- tool
- 🔧 bash(command='pnpm.cmd --filter @nexuscore/contracts build', timeout=600)
- tool [completed]
- tool
- tool
- 🔧 bash(command='git status --porcelain')
- tool [failed]
- 🔧 bash(command='Get-ChildItem packages\\contracts\\dist\\ct -Name)
- tool [completed]
- tool
- tool
- 🔧 report_execution_result(outcome='completed', summary='CT0-BE-01a 完成：新增 packages/contracts/src/ct/ 下 8 个)
- tool [completed]
- tool
- tool

## 模型最终答复

我先读规范与现有契约代码，再动手实现。规范与现有风格已读完，开始写 8 个 ct 模块。Now errors.ts 与 index.ts 追加。**CT0-BE-01a 完成报告**

1. 新增：`packages/contracts/src/ct/{presets,cycle,mission,agent,policy,decision,mission-events,runtime}.ts`（8 个模块，值+类型全导出）。
2. 新增：`packages/contracts/test/ct-schema-core.test.ts`（22 条用例，覆盖工单 14 项要求）。
3. 修改：`errors.ts` 追加 8 分区（末尾）+ 21 错误码 + 21 项 `ERROR_HTTP_STATUS`（`NXC-RUNTIME-NOT_ALLOWED` 403、`NXC-RUNTIME-CONFIG_INVALID` 400）；`index.ts` 以 `export * from "./ct/xxx.js"` 导出 8 模块。
4. 策略要点：20 动作类别 / 9 硬规则 / 4 风险级；`POLICY_ACTION_RISK` 与 `DEFAULT_POLICY_MATRIX`（4×20 全覆盖）按 §2.2/§2.3；`system_source_change`/`credential_access`/`contract_change`/`budget_increase_request` 全预设为 `requires_approval`，`policyConfigSchema.superRefine` 禁止其 override 为 `allow`，禁止 `read_only`/`internal_analysis` 为 `deny`。
5. 事件：`MISSION_EVENT_TYPES` 30 个、去重后仍 30；`schema_version: z.literal(1)`、`visibility: "mission"|"user"`；未改 `events.ts`。
6. 决策：`DECISION_REVERSIBILITIES` 额外导出；`policy.ts` 单向 import `decision.ts`（无循环）。
7. 未改：`session.ts`/`team.ts`/`profile.ts`/`dispatch.ts`/`budget.ts`/`isolation.ts`、既有测试、server/renderer、文档；未加依赖、未联网、未装包。
8. 一处实现取舍：`missionContractSchema.wake_policy` 用 `wakePolicySchema.default({})`，省略时得到规定默认值（agent_decides/3600/30/UTC），传入非法值仍拒绝。

实际运行结果（原始汇总）：

```
$ pnpm --filter @nexuscore/contracts test
ℹ tests 50
ℹ suites 19
ℹ pass 50
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 548.7379

$ pnpm --filter @nexuscore/contracts build
$ tsc -p tsconfig.build.json      # 无错误输出，exit 0
```

基线 28 → 50（新增 22），fail 0；既有 `contracts`/`team contracts`/`M4 *` 全部用例原样通过。说明：本机 `pnpm.ps1` 被 PowerShell 执行策略拦截，两条命令用同一受管的 `pnpm.cmd` 执行。
