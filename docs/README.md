# 文档索引：哪份还算数

docs/ 里有 67 份文档和 101 份历史报告。它们不是同一时刻写的，互相矛盾时
按下面这个顺序信，别自己猜。

## 当前事实（先看这些）

| 想知道 | 看 |
|---|---|
| 产品现在真实到什么程度 | 根目录 `README.md` / `README.en.md`（真实状态段随交付更新） |
| CLI 有哪些命令、验到哪一级 | `CLI_COVERAGE.md` + 中英命令手册（都由 `scripts/cli-docs.mjs` 现生成，不会悄悄过期） |
| CI 和测试怎么跑 | `CI.md` |
| 打包、真装验收、构建信息 | `PACKAGING.md` |
| 双语做到哪、还剩什么 | `I18N.md`、`I18N_GLOSSARY.md` |
| 备份格式 | `BACKUP_V2.md`（`BACKUP_SPEC.md` 是旧规格） |
| 各家执行器能力 | `CT_ADAPTER_CAPABILITY_MATRIX.md`、`HARNESS_SHAPES.md` |
| 产品决定和理由 | `PRODUCT_DECISIONS.md`（资产，保留原样） |

分册规格（A9、B45/B67、B1112、C10 等以工作包命名的文件）记录的是那一包
交付时的设计和证据，代码后来又动过的地方以代码和测试为准。

## 历史材料（只当证据，不当现状）

- `reports/` 的 101 份是早期派单报告，`VERIFICATION_*.md` 是各里程碑当时的
  验收记录。它们证明「当时测过什么」，不证明「现在还成立」——尤其完成时态的
  结论，后来被审计推翻过好几条。
- `M4_SPEC.md`、`CT*_SPEC.md`、`PLAN_*.md`、`TASK_BOOK_v2.md`、`ROADMAP.md`
  是当时的计划和规格，排期和口径都已经变过。
- `ENV_INVENTORY.md`、`VERIFY_ENV.md`、`RACCOON_ACP_GUIDE.md` 是某台开发机
  当时的勘察记录，路径已经抹成占位符，别照着配环境。
- `REMOTE_DEPLOY.md`：远程模式已经删了（单个静态令牌暴露全部 API），这份留着
  是为了知道删掉的是什么，不是操作指南。

## 规矩

新文档写清日期和它替代了哪份；结论被推翻时在原文顶部加一行指向新证据，
不要悄悄改历史。没验证过的写「未验证」，mock 的结果不许写成端到端。
