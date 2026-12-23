# 验收、性能测量和归档复核

[验收看板](evidence/eval-v3.html) · [逐例 JSON](evidence/eval-v3.json) · [跨项目验证](../generalization.md) · [独立留出组](evidence/release-holdout/METHODS.md) · [Saleor 写入复核](../saleor-ai.md) · [早期性能数据](evidence/benchmark-resources.json) · [用例清单](../../compiler/eval/manifest.json)

本目录保存本地运行证据，**尚待独立人工审阅**。用例通过只说明给定输入和断言成立。它不能证明所有目标仓库都不存在误报或漏报。时间、加速比和 token 是对本次实现的观测。它们单独显示，不参与默认正确性判定。

## 三层架构第一版

Linux x64、Node.js 24.22.3、Python 3.12.14、Chromium 156。当前[逐例记录](evidence/eval-v3.json)的输入指纹为 `0834669a996e59113346bc5bc5dd62fe6139a8271958af26bc97da783fa33973`。24 个套件的 215 项功能验收通过。编译器自检覆盖 507 个文件，结果为 `review`，阻断 0 项。注入的 3 项架构违规均被检测到。

在重新安装依赖的副本中执行 `npm test`，用时约 1,272 秒。1,608 项全部通过，失败、跳过和取消均为 0。另从干净副本生成验收记录，在开发目录运行 `eval:check` 与 `eval:diff`。两次指纹、功能结果及超标项目逐项一致。单独核对所有字段后，只有增量早停、翻页和保存至 MCP 可见的计时发生变化。三语言演示另用 CLI 和 MCP 子进程逐项对照了 9 个查询，包含保留未决点、限定方向和不同字段。

| 历史基线 | 保留 | 新增 | 移除 | 旧用例的结果或预期变化 |
| --- | ---: | ---: | ---: | ---: |
| 远端交接 `741871b` | 204 | 11 | 0 | 0 |
| 本地第一阶段 `4ea95da` | 210 | 5 | 0 | 0 |
| 上次统一语义回归 `39dd690` | 215 | 0 | 0 | 0 |

核对的是套件、阶段、标识、预期、实际结果、通过状态和回归类别。计时和样本量另计。旧测试程序中有两处判据变化。`resolution-loop/lifecycle` 先验证 AI 不能自行确认直接写入，再经人工裁决。`business-bindings/saleor-dispatch` 逐项锁定原 435 条分派，另断言 6 个值操作、7 个待定的恢复执行点，总计 448 条。新增的[语义流套件](../../compiler/eval/suites/semantic-flow.mjs)验证所有权、重新分析、执行条件、操作证据和无效输入。

单元回归中两处易混淆的断言也保留了对照。Go 的 `os.Remove` 可删除文件或空目录。[文件槽测试](../../compiler/test/policy-file-slots.test.mjs)用 `os.WriteFile` 独立锁定文件专属场景，并覆盖 `Remove` 两种对象。[实参测试](../../compiler/test/java-argument-paths.test.mjs)要求读和写各保留三个复核目标，未知调用者没有独立的输入证据时不能借用这六条路径，也不能把未决点排除或批准。

本版新增操作数和返回值证据后，[文件句柄测试](../../compiler/test/file-handle-domains.test.mjs)中原先要求没有静态访问的断言触发。调用 `Join(folder, "item")` 按值传入字符串，必须读取 `folder`。回归测试现在要求只有这一次静态读，逐项核对源位置、声明和角色，并独立验证文件句柄与目录均无静态访问，不能据此产生写入。测试用例和原保护条件均保留。

固定种子 `1795` 下的 200 组增量序列覆盖 1,309 步和 158 次故障回滚。多语言样本另有 10 组、53 个文件、50 步，含改名 29 次、平移 9 次、换行变化 6 次、恢复 6 次。两组均与全量重建核对。

### 严格预算

`npm run eval:audit -- --enforce-budgets` 在此次归档上返回 1。下列三项仍超标。三份历史基线均有同名超标项。门槛未调整，功能验收通过不能抵销超标。

| 用例 | 本次记录 | 参考值 |
| --- | --- | --- |
| `navigation-budget/route` | market 417/1,452，mixed 358/611，warehouse 374/2,663 个 token | 各不超过全读成本的 25%、42%、10% |
| `navigation-budget/triage` | 检查疑点用 577 和 611 个 token，裁决往返为 130 和 131 | 查看不超过 450，裁决不超过 250 |
| `watch-mcp-live/live-generation` | 保存至 MCP 可见用时 1,543.7 ms | 不超过 500 ms |

与 `39dd690` 相比，三个路由与两个疑点查看的 token 数相同，两处裁决往返分别增加 3 和 1 个 token。另一次独立复跑的保存至 MCP 可见耗时为 1,136.8 ms，同样超标。监听耗时会受并发负载影响。另有 20,001 条引用的逐页和跳页校验，以及 12 MiB 长文件的内存限制检查，均在门槛内。

### 真实项目验证

固定上游提交后，先记录原始分母与预测，再与独立意见比较。详见[39 个仓库的首次结果与回归](../generalization.md)、[逐声明排除审计](evidence/generalization/architecture-v1/exclusions.json)、[引擎冻结后新增的四个项目](evidence/release-holdout/METHODS.md)和[当前 223 个疑点](evidence/current/saleor-resources.json)。这些指标与 215 项功能验收分别报告。检测到候选、允许提交复核、批准后完整入图是三个不同的结论。

## 4ea95da 阶段观测

以下为先前 Linux x64、Node.js 24.22.3、Python 3.12.14、Chromium 156 下的记录，验收输入指纹以 `83fb0f44958d` 开头。[历史性能基准](evidence/benchmark.json)和[手工业务记录](evidence/business-saleor.json)保留了 P0 自动化测试的测量值，输入指纹以 `19352ace955e` 开头。

交接提交 `741871be6a40e28b0c2f34aca3f0c33d49de808f` 在新环境重跑了 295 个测试和 22 个套件的 204 个用例。原始写入实验的[评分](evidence/saleor-ai.json)和[候选声明](evidence/saleor-bindings.json)都与交接归档逐字节相同。当前清单有 23 个套件、210 个用例，新增的 [django-resources](../../compiler/eval/suites/django-resources.mjs) 验证双目标归因、依据缺失、配置漂移和导入改向。保留原有用例、断言、比较程序和性能参考值。

本轮 `npm test` 通过 433 项，失败 0 项，跳过 0 项。210 个验收用例全部通过。与交接版对照共有 204 例，新增 6 例、移除 0 例。原来的 200 例逐项完全相同，另 4 例只有测量字段变化，涉及增量时间、自检文件数、连续翻页和热更新耗时。编译器自检覆盖 213 个文件，结果为 `review`，没有阻断项。另行插入 3 处架构违规后均被检出。加 `--enforce-budgets` 时严格对比退出码为 1，超出参考值的仍是交接版已有的三项。

更早的 P0 提交 `59af3a5` 与交接版相比，`business-bindings/saleor-dispatch` 的疑点总数从 440 降至 435。严格比较会将该字段变化列在 `stale-miss` 下。[按位置核对](../business-validation.md)确认移除的都是查询选项，管理器改动后仍有 10 个裁决过期。

独立写入实验在[原始 223 个位置](../../compiler/test/saleor/may-write-sites.json)上同时核对[写入位置和资源对](evidence/saleor-resources.json)，另有[库存管理器变更](evidence/saleor-stock-reviewed.json)、[真实版本往返](evidence/saleor-revision-drift.json)和[跨项目核对表](evidence/django-review.html)。离线测试重建各组预测和分数。全库复现需有对应提交的本地 Git 目录。新增模型意见来自隔离的 AI 会话，未调用远程模型 API。

另从 Django 5.2.20 的 182 个测试模型文件独立枚举 [31 个显式指定存储的字段](evidence/django-storage-fields.json)。其中 27 处引用本文件模块级创建的存储实例，L2 关联的 17 处均与独立 AI 标注一致。其余 4 处使用导入的默认代理、传入类或就地构造实例。这组只核对字段归因，单列[抽样范围和复现步骤](../django-validation.md#django-框架的存储字段)。

另外在临时目录做过一次跨版本检查。用交接代码和[发票样例](../../compiler/eval/suites/django-resources.mjs)分别建四个 v3 库，保留旧批准、无写入意见、弃权和待批草稿。新版本普通同步撤回旧批准的写边，预览旧草稿时返回 `STALE_PROPOSAL`。显式重分析时两路测试替身仍只报数据库，四种情况下都只得到部分候选，均未生成写边。再次重分析的请求数为零，增量与全量静态摘要相同。该次检查不计入套件用例数。

固定种子 `1795` 下，200 组增量序列共 1,309 步，含 158 次故障回滚。事实写入、裁决重验、世代提交、报告发布四个故障点分别覆盖 43、41、32、42 次。另有 10 组 53 文件的多语言序列，共 50 步，覆盖改名、平移、换行符和恢复。

### 增量同步

| 编辑场景 | 重解析文件 | 重链接键 | 增量耗时 | 同一次编辑全量耗时 |
| --- | ---: | ---: | ---: | ---: |
| 50 文件，修改 TypeScript 函数体 | 1 | 0 | 20.7 ms | 1,302.7 ms |
| 50 文件，修改跨语言 ABI | 5 | 1 | 146.9 ms | 1,314.9 ms |
| 1,250 文件，修改 TypeScript 函数体 | 1 | 0 | 128.3 ms | 1,786.1 ms |
| 1,250 文件，修改一个导出签名 | 11 | 1 | 147.2 ms | 1,729.5 ms |
| 10,000 文件、64 MiB，修改一个函数体 | 1 | 0 | 1,080.7 ms | 3,450.3 ms |

本轮在归档后单独运行基准，输入指纹与当前验收一致。每行的增量与全量事实摘要均一致。1,250 文件的函数体编辑加速比为 13.9 倍，低于 15 倍参考值。50 文件的 ABI 改动涉及共用符号表的 5 个 C 与 C++ 文件。容量样例冷启动 5,954.7 ms，超出文件数或字节数限制的请求都被拒绝并保留上一代。

1,250 文件项目没有改动时耗时 228.7 ms，包含快照、缓存读取、判定与提交。只改空行时耗时 170.8 ms，重解析 1 份源码，未重跑框架或链接器，复用 47 项配置与存根。

### 复用解析进程

| 单文件编辑 | 每次启动进程的中位数 | 复用进程的中位数 | 加速比 |
| --- | ---: | ---: | ---: |
| Java | 137.2 ms | 13.5 ms | 10.2 倍 |
| Python | 75.9 ms | 12.7 ms | 6.0 倍 |
| SQL | 575.7 ms | 11.5 ms | 50.1 倍 |

每组的 8 对快照事实摘要均一致，常驻组每种语言只启动 1 个进程。Java 使用当前版本的 Tree-sitter 解析器。该样例没有测量 JVM 启动或全仓构建时间。

### 导航与复核成本

`navigation-budget/route` 和 `navigation-budget/triage` 两个用例超出 token 参考值。两项在原 0.7.0 归档中也已超出。当前返回的结构与依赖摘要、静态结论、裁决后结论和假设 ID 会增加 token 成本。测量保留原请求和完整响应，参考值未变。另有 `watch-mcp-live/live-generation` 在本次归档时超过 500 ms 的时间参考值。

| 导航任务 | 实际 token | 参考值 | 结果 |
| --- | ---: | ---: | --- |
| market 查找并路由 | 379 / 1,452 | 全读的 25% | 26.10%，超出参考值 |
| mixed 查找并路由 | 358 / 611 | 全读的 42% | 58.59%，超出参考值 |
| warehouse 查找并路由 | 374 / 2,663 | 全读的 10% | 14.04%，超出参考值 |
| 50 文件项目，检查一条疑点 | 577 | 450 | 超出 127 |
| 164 文件项目，检查一条疑点 | 611 | 450 | 超出 161 |
| 上述两项裁决往返 | 129 和 130 | 250 | 均在参考值内 |
| 20,001 条引用，首条和指定位置 | 87 和 89 | 120 和 95 | 均在参考值内 |

引用用例逐项检查 667 页并验证 12 次跳页，连续扫描耗时 375.2 ms。12 MiB、1,000,017 行的检索通过 96 MiB 老生代限制。监听写入后，原 MCP 进程用 567.4 ms 读到了新世代，高于 500 ms 参考值。交接归档这两项分别为 379.4 ms 和 780.2 ms。交接版当时还在并行回放业务数据。单次时间不代表稳定时延。路由和分诊 token 均与交接归档相同。

## 如何复现

从仓库根目录操作。环境准备和浏览器路径见 [README](../../README.md)。不要把真实项目的策略、裁决或访问凭据写入测试夹具。

```sh
npm ci --ignore-scripts
npm run setup:analysis
npm run test:contract
npm run test:generalization -- --archive
npm run verify:all
```

先检查受影响的证据链。在输入稳定后运行一次 `verify:all`，它已包含 `npm test`、`eval:audit`、`eval:check` 和 `eval:diff`。如需历史对照，以下命令复用检查产生的候选文件。需要本地保留这三份提交对象。

```sh
npm run eval:diff -- --base 741871be6a40e28b0c2f34aca3f0c33d49de808f --candidate output/eval-v3.json
npm run eval:diff -- --base 4ea95daf268de7d84b7437c35f5e31c3f1052841 --candidate output/eval-v3.json
npm run eval:diff -- --base 39dd69037837bea07379d03360ac4dc63ffd7a66 --candidate output/eval-v3.json
```

| 命令 | 读取和写入 |
| --- | --- |
| `npm run demo:architecture` | 在临时目录用三语言示例核对静态查询、拒绝不完整提议、模拟人工裁决、撤回和重分析。生成[三张地图和查询数据](../architecture-v1.md#运行三语言示例) |
| `npm run test:contract` | 88 项针对性检查，覆盖实参隔离、读写方向、操作数和返回值、定向排除、授权、复核、失效和离线投影 |
| `npm run test:generalization -- --archive` | 仅用固定资料重算四批回归及报告。加上游核对时改用 `--fetch --check`。版本冻结后的四仓样本另有[独立入口](evidence/release-holdout/METHODS.md#复现) |
| `npm test` | Node 测试，包括离线地图、归档看板、CLI 和 MCP 子进程。测试项目在临时目录创建 |
| `npm run test:business` | 校验固定的 Saleor 库存源码和许可证，调用 CLI 复现完整、部分和过期裁决。扩展样本与历史回放见 [Saleor 实测](../business-validation.md) |
| `npm run test:saleor-ai -- --saleor <checkout>` | 从指定的本地 Git 库读取固定提交，全量分析 Saleor。逐份校验并回放两路意见，核对 223 处疑点的写入判断和目标，模拟审批并测试三类依据变化。另取 28 处继承模型调用单独试分析。见[复现说明](../saleor-ai.md#如何复现和解读) |
| `npm run test:saleor-ai -- --saleor <checkout> --prompt-replay` | 用更新后的指令重新取得的 23 对回答单独[复测](evidence/current/saleor-prompt.json)，同时核对角色协议和上下文。沿用同一组写入与目标断言 |
| `npm run test:saleor-stock -- --saleor <checkout> --full` | 替换库存管理器，逐一核对原有 33 处访问和 7 处求值的直接归因，比较增量与全量，再还原源码 |
| `npm run test:django-holdout -- --cohort history` | 按源码独立抽样，保留未匹配的调用。对比写入判断和资源对，包括缺少的目标。见[各批次的源代码和命令](../django-validation.md#复现) |
| `npm run test:incremental` | 单独运行增量属性测试。可用 `--mixed` 切换至多语言项目。用 `--runs`、`--seed` 指定次数和种子，失败后带上 fast-check 给出的 `--path` 复现收缩后的序列 |
| `npm run eval:sync` | 校验实际命令、原子操作、内置插件、规则名和用例清单，输出当前指纹。不会改写预期值 |
| `npm run eval` | 在 `output/` 生成候选 `eval-v3.json` 与 `eval-v3.html`，失败也保留具体用例 |
| `npm run eval:diff` | 默认比较本目录的归档与候选。`-- --base 旧.json --candidate 新.json` 也可传完整 Git 提交 ID。读取提交时会核对原始字节、清单和归档指纹，不执行该版本的代码 |
| `npm run eval:audit` | 复核代码边界、清单、归档输入指纹以及看板是否能从 JSON 原样生成 |
| `npm run eval:check` | 重新执行并核对归档。输入指纹变动但证据尚未更新时也会失败 |
| `npm run benchmark` | 在临时项目测量冷启动、无改动、格式调整、函数体编辑、签名或 ABI 变化、解析进程复用和容量边界。默认写 `output/benchmark.json`，可加 `-- --skip-capacity` |
| `npm run test:map`、`npm run test:map:eval` | 分别单测架构地图和验收看板 |

`npm run eval -- --phase 3` 执行第 0 到第 3 阶段。`--phase` 可选 0 到 5，部分运行的候选文件名带阶段号。`npm run eval:diff -- --phase 3` 对照相同的阶段范围。`npm run eval:diff -- --enforce-budgets` 额外把导航、分诊、翻页和热更新超出参考值视为失败。单独基准脚本记录的墙钟时间不在这个开关内。

## 目标如何落到测试

| 阶段 | 套件 | 可核对的结果 |
| --- | --- | --- |
| 0 | `clean-boundary` | 原型清理、公开 Schema、含写文件和建库语句的输入没有执行 |
| 1 | `atomic-kernel`、`operation-history` | 契约负例、读写隔离、事务回滚、路径保护、存储升级、日志、撤销和导出 |
| 2 | `plugin-ecosystem`、`static-precision`、`bindings`、`uncertainty-fidelity`、`workers`、`provider-packs` | 外部 ESM 与 stdio 组合、进程复用与故障恢复、框架规则、符号候选、静态路径与反例、12 类疑点、语法错误和源码坐标 |
| 3 | `polyglot`、`release-history`、`l2-incremental`、`structural-drift`、`incremental-properties` | 多语言、结构和依赖漂移、两级早停、反向失效、ABI、DDL、变体、插件开关、随机多步差分和故障注入 |
| 4 | `resolution-loop`、`business-bindings`、`ai-bindings`、`django-resources`、`reasoning` | 三值表、规则与路径假设、独立模型提案与复核、文件及数据库目标、业务依据和调用方漂移、候选、归因、转人工、撤销、私有入口、未授权写入、回调分级、编译器自检及违反规则的负例 |
| 5 | `semantic-flow`、`l3-auto-derive`、`navigation-budget`、`watch-mcp-live`、`integrity` | 入口和拓扑、版本变化、离线交互、长文件检索、大量引用、跨进程世代更新、变异检测 |

用例排序和输入见[清单](../../compiler/eval/manifest.json)，执行逻辑见[套件目录](../../compiler/eval/suites/)。原单语和多语言样例之外，还使用[文档发布](../../examples/review/)和临时生成的不同规模项目。浏览器测试在禁用网络的独立 Chromium 页面载入完整导出 HTML，检查页面错误、请求、状态过滤、源码定位和窄屏布局。它不测试操作系统的默认打开程序或浏览器对 `file://` 的管理策略。

## 在 0.6.0 历史上回放

[历史套件](../../compiler/eval/suites/release-history.mjs)在临时 Git 仓库中逐个读取 33 份静态历史、204 个标签对应的版本。用 `good` 或 `clean` 的声明执行 `pr`，按标签校验代码判定、配置变化、违规位置和关键不确定性。原始 bundle 保持字节不变。旧地图、安装脚本和目标程序均不参与分析。另有 [Rust/C 和 Saleor 源码切片](../../compiler/test/upstream.mjs)，读取前核验来源清单中的 SHA-256 和 Git 对象 ID。

四份历史在原始正常版本中也有无法静态证明的受保护行为。`dispatch` 和 `jdbc` 使用 Java 反射，`focused-cpp` 使用间接虚调用，`ownership-callback` 传递函数地址。它们在默认策略下阻断，测试会核对这个结果。`focused-knex` 和 `focused-reflect` 中通过未绑定查询客户端修改受保护表的版本也会阻断，证据保留为待复核的潜在写入。

[本仓工作流](../../.github/workflows/invaria.yml)直接对照 26 个正常项目。剩余的 `examples/boundaries/dispatch` 和 `examples/boundaries/jdbc` 由带有阻断断言的套件覆盖。候选评估仅以 Git 对象读取，工作流执行的是可信基准的代码。候选归档与清单必须一致，但指纹不能替代在受信环境中运行候选版本。首次从旧版升级时需独立审核 v3 基线，旧版 v2 与 v3 的归档格式不同。

## 测量口径

- [属性测试](../../compiler/eval/suites/incremental-properties.mjs)对应改造建议中的 S7，纳入本仓 Eval v3 第 3 阶段。每步在新目录和新数据库中重新计算事实、架构模型和投影。故障时核对回滚前后的库文件和所有可见状态。另用一个故意错误的性质检查失败序列能否收缩并报告回放路径。
- [增量用例](../../compiler/eval/suites/l2-incremental.mjs)分别保存新旧字段的对照结果。`edit-matrix`、`variants` 以 0.7.0 的字段计算跨版本摘要。`edit-fingerprints`、`variant-fingerprints` 另跑相同的 12 次变化，保存全部字段的摘要，包括语法、直接依赖和宏展开信息。所有用例内的增量与全量比较均使用完整事实。
- 增量与重新执行 `sync --full` 使用同一份修改后的源码。案例比较规范化摘要和序列化字段顺序，独立基准脚本比较 L2 的 `factsSha`。加速比按同一次编辑的全量时间除以增量时间。首次运行和已加载分析器的运行成本可能不同。
- 解析进程对照在同一 Node 宿主内使用两个独立单文件项目和数据库，分别用单次进程和常驻进程同步。每种语言先记录初次构建，再依次应用相同的 7 次编辑，核对 8 对事实摘要，取 7 次编辑的中位数。单次进程的数据不包含 Node 本身的启动时间。
- `warehouse` 是 50 个多语言文件的合成项目。大项目另有 1,200 个 TypeScript 文件，其中 10 个调用方直接依赖被修改的声明。容量测试用每文件一个简单函数和填充注释构成 10,000 文件、64 MiB，测量的是输入容量，不能外推到同体积的密集语法树。超出文件数和字节数时均需拒绝，并保留上一代。
- 使用 `gpt-tokenizer` 的 `o200k_base` 计量。全读串包含文件名和原文。路由计入 `find` 与 `route` 的请求参数和返回对象。分诊计入筛选请求、单条队列返回、检查请求与完整检查结果。裁决计入请求与返回。引用页按单条返回对象计。以上均不含 MCP 的 JSON-RPC 外层、系统提示、模型输出或人工阅读时间。
- 大量引用的连续翻页复用同一进程内的已提交投影和索引。首读、切换查询条件或切换世代需要建立索引。受限内存检索单独启动 `--max-old-space-size=96` 子进程，限制 V8 老生代，进程总内存可能更大。
- 热更新从写入文件开始，经过监听去抖和 SQLite 提交，到已运行的 MCP 进程读到新世代为止。时间均为本机一次运行的样本，受硬件和并发负载影响。

## 提交前复核

1. 保留上一份已审阅的 JSON，先生成候选，再对比逐例增删和结果变化。新增覆盖无法抵消其他用例失败。若只是改了输入也要查看 `inputsChanged`。
2. 分开核查静态确定边、错误、未确认目标和裁决来源。对摘要变化重跑相应用例，追溯到具体字段。增量等价校验比较同一版程序的增量和全量；与上一版的事实摘要变化属于另一项检查。
3. `npm run eval:record` 仅用于本地完整运行，成功时会覆盖归档 JSON 和 HTML。设置 `CI` 或只运行部分阶段时会拒绝记录。不要在持续集成里调用它。独立性能记录可用 `npm run benchmark -- --out output/benchmark.json` 重新取得，对照环境、指纹和结果后再归档。
4. 再运行 `eval:audit`、`eval:check`、`eval:diff` 和 `test:map:eval`。请另一位审阅者核对清单、测试断言、候选与原归档的逐例差异后再提交。记录动作本身不表示已经获得批准。

输入指纹按相对路径、长度和原始字节覆盖 `compiler/`、`integrations/mcp/`、`examples/`、`scripts/github/`、`.github/workflows/`、静态历史 `docs/gate/evidence/*.bundle`、`invaria.json`、`package.json`、`package-lock.json` 和 `docs/schema-v3.json`。它不包括工作区状态、依赖安装目录、评估结果、根目录说明文档、输出或本地浏览器二进制。归档用于发现内容漂移，不提供数字签名。
