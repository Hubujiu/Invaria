
# 如何读验收材料

当前版本见[验收总表](../verification.md)。[run.json](run.json)给出每个 Git 包的摘要、场景结果、界面与产物校验计数。`*.bundle` 是可独立克隆的 Git 仓库。在可信工作区用 `git clone docs/gate/evidence/cgo.bundle /tmp/invaria-cgo` 查看示例历史，或用 `npm run test:bundles` 从合集的 34 个 Git 包独立复验 81 个状态。`npm run test:focused` 重建三份动态行为 PR，`npm run demo:contracts` 重建两份契约历史。

| 要核实的结论 | 本次材料 |
| --- | --- |
| 编译、门禁与诊断 | [主日志](checks.txt) · [TypeScript 商店](report.json) · [五语](multi-report.json) · [五语混合](mixed-report.json) · [扩展](extended-report.json) · [十六语混合](warehouse-report.json) |
| 参考项目实测 | [七组源码](market-comparison.json) · [AEL 严格检查](market-ael.txt) · [跨语言对照](reference-matrix.json) · [口径与取舍](../comparison.md) |
| 行为验证 | [重试](contracts-report.json) · [分构建验证](contracts-native-report.json) · [原生 PR](contract-fast.png) · [重放](contracts.txt) · [浏览器](contracts-browser.json) |
| 版本同步评测 | [评测结果](eval.json) · [评测日志](eval.txt) · [35 组 Git 数据变更](eval-mutations.json) · [逐项变更程序、位置与实测值](program-controls.json) · [双向引用上线前后](eval-diff-refs.json) |
| 独立复现 | [安装](install.txt) · [工具链](doctor.json) · [适配器](languages.json) · [Java 冷启动](java-startup.json) · [工具仓合并演练](workflow.txt) · [业务仓合并演练](consumer-workflow.txt) · [Git 重放](bundle-replay.txt) · [归档确定性](bundle-repeat.json) · [源码和 PR 负向测试](history-test.txt) · [MCP](mcp.txt) · [新克隆回归](regression-clean.txt) · [带历史样本回归](regression.txt) |
| 安装包的 60 个形参样本 | [两次安装对照](release-ts-params-summary.json) · [逐项检查](release-ts-params.json) · [精简重放](release-ts-params-focused.json) · 对应源码仓 `scripts/releases/0.6.0/` |
| 运行与外部样本 | [编译链接](runtime-extended.txt) · [Django](django-runtime.txt) · [SQLite](sqlite-runtime.txt) · [Saleor](saleor.json) · [原生源码](native-holdouts.json) |
| 独立离线验收入口 | [PR 违规](review-pr.png) · [本机 HTTP](loopback.json) · [批发写入路径](review-path.png) · [手机](review-mobile.png) · [成本与对照](review-stats.png) · [离线浏览器及导出摘要](review.json) · [生成及过期检查](review.txt) · 对应 Git 源码仓 `scripts/review/` |
| 浏览器实测 | [加载与操作超时](navigation-budget.json) · [原始商店](browser.json) · [规则影响](policy-effects.png) · [规则影响手机版](policy-effects-mobile.png) · [混合](multi-browser.json) · [扩展](extended-browser.json) · [压力和交互](production-browser.json) · [合集](showcase-browser.json) · [测评筛选](eval-browser.json) |
| 路由和规模 | [仓库导航](warehouse-bulk.txt) · [跨语言导航](hybrid-navigation.json) · [MCP 计量](mcp-tokens.json) · [增量与全量](benchmark.json) · [合成大图](scale.json) · [10,000 个文件](capacity.json) |
| 多构建、分派与反射 | [场景](boundary-report.json) · [浏览器](boundary-browser.json) · [真实程序](language-runtime.json) · [运行日志](language-runtime.txt) · [宏模块重建](wasm-rebuild.txt) · [平台明细](rust-platforms.json) · [对照日志](rust-platforms.txt) |
| 补充 PR | [调用记录](focused-replay.json) · [浏览器检查](focused-browser.json) · [C++ 虚调用](cpp-review.png) · [Knex 注入](knex-review.png) · [反射选方法](reflect-review.png) · [读与删](focused-reflect-runtime.json) · [运行日志](focused.txt) |
| 数据库操作 | [同进程驱动](sqlite-drivers.json) · [双进程预留](sqlite-process.json) · [汇总与用例摘要](database-reports.json) · [SQLAlchemy](sqlalchemy-runtime.json) · [异步执行和协程](async-sqlalchemy-runtime.json) · [aiosqlite 直接调用](aiosqlite-runtime.json) · [Kysely](kysely-runtime.json) · [Node 标签模板](tag-runtime.json) · [Knex 直连](knex-runtime.json) · [原生驱动复核](knex-native.json) · [Knex 注入](builder-runtime.json) · [Drizzle](drizzle-runtime.json) · [Drizzle 原生驱动](drizzle-native.json) · [执行日志](orm.txt) · [原生对照日志](drivers-native.txt) · [实跑汇总核验](database-live.txt) |
| 原生数据库与外部调用 | [C](c-sql-runtime.json) · [C++](cpp-sql-runtime.json) · [16 语言重放](client-replay.json) · [语句及结果](client-replay.txt) · [两进程库存竞争](sqlite-process.json) · [回调汇总成本](callback-cost.json) · [上游复验](holdouts.txt) |
| 跨语言共享账本 | [JDBC](jdbc-runtime.json) · [database/sql](gosql-runtime.json) · [rusqlite](rusqlite-runtime.json) · [外部客户端](opaque-runtime.json) · [执行日志](jdbc-runtime.txt) · [真实 PR](jdbc-pr.png) · [路由](jdbc-path.png) |
| 离线交付 | [发行说明](../release.md) · [解压后断网验证](distribution-smoke.txt) · [167 个固定依赖归档](assets.txt) · [历史 SQLite 环境差异](wal-comparison.txt) |
| 参考工具 | [对照说明](../comparison.md) · [AEL 命令输出](ael-native.txt) · [两个配置下的退出码](reference-matrix.json) · [调用图示例](reference-cgo-good.json) |

<!-- invaria:eval -->

测评截图　[C++ 生命周期](eval-cpp.png) · [C# 委托与反射](eval-csharp.png) · [数据库手机版](eval-database-mobile.png) · [数据库](eval-database.png) · [Drizzle 重复执行](eval-drizzle.png) · [Go 接口与反射](eval-go.png) · [JavaScript 动态调用](eval-javascript.png) · [JVM 反射](eval-jvm.png) · [测评总览手机版](eval-mobile.png) · [C 回调地址与运行时选择](eval-program.png) · [Python 模式匹配](eval-python.png) · [TypeScript 动态调用](eval-typescript.png) · [测评总览](eval.png)

<!-- /invaria:eval -->

编译器正式产物是 `model.json`、`verdict.json`、`index.html`、`results.sarif`、`summary.md`、`manifest.json`。它们的哈希在各项目报告中。墙钟时间、系统临时目录和浏览器渲染耗时属于实测环境信息，不参与模型计算。工具链与输入变化后应重建证据，不应手改校验值。

## 历史对照

保留初期 TypeScript 项目的 `acceptance.txt`、`unit.txt`、首批多语言的 `multi-acceptance.txt`、`sample-runs.txt`、早期扩展的 `extended-acceptance.txt` 和 `workflow-20.txt`。这些文件记录当时的范围、参数和输出，当前覆盖以本页上表为准。`ael-0.2.txt`、`cbm.txt`、`scip*.txt`、`cst-facts.txt` 和 `python-probe.txt` 用于核对早期技术选型，详见[对照说明](../comparison.md)。
