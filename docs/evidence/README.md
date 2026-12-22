# 验证证据

探针和真实端到端的原始证据放这里：`docs/evidence/<harness>/<日期>-<场景>/`。
规矩见 `docs/VERIFICATION_GOVERNANCE.md`。

2026-12-20 A1 落地时这里是空的，这就是现状：七家真实执行器验证轴全部未验证。
codex 和 cc-haha 在旧代码路径上有过真实运行记录（`docs/VERIFICATION_REAL_TEST_1.md`、
`docs/VERIFICATION_M4.md`），但原始证据当时放在被忽略的 `.dispatch/` 里没入库，
所以只算历史。A19 真实端到端会往这里填，填一家、矩阵里抬一家。

2026-12-20 A2 已填进 `a2-probes/`：七家零成本探针的脱敏原始证据（122 个场景，
每份带快照守卫记录），结论在 `docs/HARNESS_SHAPES.md` 的 A2 标注一节。这批证据
没抬任何一家的等级——探针录的是真实失败形态，还推翻了好几处适配器假设，
「知道真 CLI 长什么样」和「适配器过关」是两回事。适配器按证据改完、复跑探针
对得上，才谈 `probe_passed`。
