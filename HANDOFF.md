# Invaria v3 开发交接

本轮在 `work` 的 [P0 业务绑定](docs/business-bindings.md)（`59af3a5`）上加入 [AI 独立复核](docs/ai-provider.md)。[改造说明](docs/architecture-0.7.md)列出取舍、验证入口与适用范围。包版本为 `0.7.0`，协议和存储版本为 3。保留 0.6.0 的静态样例、上游源码切片、业务仓门禁和 GitHub 保护检查。旧工作台、运行时验证、执行回执和手写地图已退出核心。

## 2026-12-22 换环境交接

开发停在 **P1.1 到 P1.5 已实现，Saleor 固定样本已复核**。分支为 `work`，起点是 `c8361c2`，P0 是 `59af3a5`。本次停在交接，不再扩展功能。新环境先核对远端提交，查看[分阶段设计](docs/architecture-0.7.md)、[模型接入](docs/ai-provider.md)和[实验报告](docs/saleor-ai.md)。[离线逐条核对表](docs/gate/evidence/saleor-223.html)可下载后直接打开，选“部分候选”查看完整关系图还缺的 5 处写入。

### 已完成的流程

- **P1.1 和 P1.2** 从已提交的 L2 快照提取疑点上下文。保留源码、参数、符号、上游与下游证据。先用 `bindings context` 检查输入，再用 `bindings generate` 生成候选。手工声明和 AI 建议共用 `invaria.bindings.json`。
- **P1.3** 两个独立会话对同一份证据分别作答，互相看不到答案。通过 `bindings reviews` 查两份意见，通过 `bindings preview` 检查变更，按世代和摘要显式 `bindings import`。完整写入和开放候选集的完整声明须人工批准。L1 只叠加有效裁决，L3 沿用归因、假设和候选展示，L2 静态结论保持独立。
- **P1.4** 普通同步先让旧依据失效。`sync`、`check`、`watch` 加 `--reanalyze` 后才会对变化的依据重新调用模型。分析失败、分歧、弃权、无写入意见均不能恢复旧批准。新增疑点仍需首次生成。分页时 `nextOffset` 可能为 0，缺少该字段才是末页。写入配置后先同步或预览导入，跨世代用确定的 ID 接续。
- **P1.5** Python 解析器和 Django 插件处理可证明的查询构造、锁选项、求值读取、删除、管理器和返回值。覆盖方法、重绑定与不明接收者保留疑点。生产代码不读取测试标签。并行开发和交叉复核已完成，包括旧裁决恢复、上下文漂移、写入冲突与分页漏项。

### 结果与限制

- 固定提交 `b53cd6818e1bfa31037f27285a248bd89aa1dd06`，排除测试、迁移后共 1,145 个 Python 文件。按原始位置匹配 223 个跨边界潜在写入，4 个疑点 ID 发生变化。全库静态疑点从 27,186 降至 26,919，门禁仍为 `review`。
- [独立源码复核](docs/saleor-reference.md)给出 24 处可能写入和 199 处无写入。L2 判明 200 处，其中 18 处写入。对剩余 23 处取得 46 份独立回答，生成 [6 条声明](docs/gate/evidence/saleor-bindings.json)。按两路一致意见和静态判断合计，24 处命中，明确误报 0、明确漏判 0。模拟批准后完整写边仅 **19/24**。5 处 `EventPayload` 涉及未建模的私有文件存储，17 处无写入意见仍待审。仅看完整写边会漏掉这 5 处。该清单用于过规则开发，不能外推到其他项目或未发现的位置。
- [评分与变更实验](docs/gate/evidence/saleor-ai.json)包括移除 `Checkout.set_country` 保存和向 `sellable` 添加写入。前者撤回 1 条写边，后者重分析 10 处、检出 6 处写入、保留 4 处无写入。还原后 6 条写边均撤回。实验均在临时目录模拟批准，未运行 Saleor、连接业务数据库或修改上游检出。
- 默认评测会重建静态快照并逐项核对上下文摘要，再回放[冻结的两路回答](compiler/test/saleor/ai-answers.json)。本机命令适配器回放结果一致，远程适配器只做模拟响应测试。未调用付费远程 API。若上下文变化，重新独立分析受影响的位置，不可只更换摘要。新环境没有旧环境的 SQLite、模型配置、密钥或 `output/` 临时副本。

### 新环境复现

需要 Node.js 24、npm、Git、Python 3.12 和 pip。完整测试还需 Chromium 或 Chrome，必要时设置 `INVARIA_CHROMIUM`。在新检出的仓库根目录运行。先用离线命令验证交接，默认无需任何模型密钥。

```sh
git status -sb
git fetch origin work
git rev-parse HEAD origin/work
npm ci --ignore-scripts
npm run setup:analysis
node --test compiler/test/ai-bindings.test.mjs compiler/test/ai-workflow.test.mjs compiler/test/analysts.test.mjs compiler/test/django-semantics.test.mjs compiler/test/saleor-ai.test.mjs compiler/test/saleor-reference.test.mjs
npm run eval:audit
```

完整业务回放从 Git 读取固定提交。已有本地 Saleor Git 库时直接设置 `SALEOR`，可跳过初始化和获取提交。扩展的 146 文件及历史回放见 [P0 复现说明](docs/business-validation.md#复现)。

```sh
SALEOR=$(mktemp -d)
git init -q "$SALEOR"
git -C "$SALEOR" fetch --depth=1 https://github.com/saleor/saleor.git b53cd6818e1bfa31037f27285a248bd89aa1dd06
mkdir -p output
node compiler/test/saleor-reference.mjs --saleor "$SALEOR"
npm run test:saleor-ai -- --saleor "$SALEOR" --out output/saleor-ai.json --bindings-out output/saleor-bindings.json
cmp docs/gate/evidence/saleor-ai.json output/saleor-ai.json
cmp docs/gate/evidence/saleor-bindings.json output/saleor-bindings.json
```

只有需要重新调用模型且获准处理该源码时，按[提供方说明](docs/ai-provider.md)设置 `INVARIA_AI_PROPOSER`、`INVARIA_AI_REVIEWER`，另存 `--live` 结果。不要把提供方设置放入业务项目。两路独立请求可以使用不同模型。

### 核验与可继续的工作

- 本轮 `npm test` 295 项通过。Eval v3 共 22 个套件、204 例，`eval:audit`、`eval:check`、`eval:diff` 和 `test:map:eval` 均通过。相对 `c8361c2` 保留全部 182 例，新增 22 例。相对 P0 严格比较有一处 `stale-miss`，三文件 Saleor 样例疑点 440 变为 435，已核实减少的是 5 个查询选项，10 个相关裁决仍按预期失效。详见[验收记录与超预算项](docs/gate/README.md)。复核用 `npm run verify:all`，不要一开始就用 `eval:record` 覆盖归档。
- 合并 P0 和 P1 的额外全库实测保留 7 条手工声明并生成 6 条 AI 声明，模拟批准后 10 个完整裁决、8 个部分候选。替换库存管理器后 10 个手工裁决失效，6 条 AI 声明仍有效，5 条无写入意见需要重分析。增量和全量静态事实摘要相同。
- [库存管理器变更明细](docs/gate/evidence/saleor-stock-drift.json)单列这次受控改动的 33 个原静态访问位置。17 处写入和 9 处读取转为 `may-write`。另外 7 处迭代、布尔求值或列表转换不再有直接读取归因，同一作用域仍有上游调用疑点。若继续检查此问题，先筛选 `rows[].after === "missing"`，核对 [Django 插件](compiler/plugins/builtin/frameworks/python.mjs) 的 `returnedQueryset`、`queryEffect` 和 `changesEvaluation`。没有证据时不要恢复确定边。这组受控变更不计入 223 处原始评分。
- 继续时优先核对误报、漏判和目标完整性。可选方向包括对新版本或留出样本独立盲审，以及为私有文件存储建立可验证的资源符号。在有可靠证据之前保留 5 条部分候选和 17 条待审意见。没有默认批准或关闭风险的后续任务。

## 一次同步的完整路径

1. [命令注册](compiler/commands/index.mjs)将独立操作组装为有序步骤。[命令内核](compiler/core/command.mjs)分配一次事务，根据每步的读写模式传入存储句柄，统一校验参数和返回值。可选步骤由命令选择，成功的写步骤统一追加 `op_log`。CLI 和 MCP 从同一份注册表生成描述。
2. [快照](compiler/core/snapshot.mjs)读取工作区或 Git 对象。源目录由调用者指定，分析配置来自快照中的 `invaria.analysis.json`。基础规则从内部策略读取，仓库中的 `invaria.json` 只在显式导入时读取。
3. [L2](compiler/ops/l2/)根据内容摘要、插件指纹、构建选项、虚拟声明和依赖计算需要重做的解析。每个语言插件返回符号、导入、导出、语法锚点等。框架按锚点提升资源语义，链接器按键匹配提供方和使用方。每层输出先校验，再进入缓存。内置框架和链接器走[坐标映射](compiler/core/coordinates.mjs)，可选符号来源只补充候选。
4. [裁决](compiler/ops/uncertainty/decisions.mjs)独立写入历史和当前状态。同步时按作用域语法、直接依赖、候选及补充目标的摘要重验。过期记录保留但不再生成补充关系，已消失的位置进入历史。构建变体参与不确定性 ID 的计算。
5. [L1](compiler/ops/l1/)把本代静态事实与有效补充关系组成判定视图，绑定模块、实体和公开入口，检查所有权、依赖、分层、环、签名及不确定性策略。路径只经过已确认的调用，写入证明停在所有者边界。受保护状态的反向可达性由同事务 SQLite 递归查询计算。[三值判定](compiler/model/reasoning.mjs)为规则、诊断与路径标出假设。
6. [L3](compiler/model/projection.mjs)从模型和静态事实自动派生模块、入口、已确认路径、未确认前沿和覆盖数据。[查询](compiler/ops/l3/navigation.mjs)和[报告](compiler/web/)使用同一投影。
7. [存储](compiler/core/store.mjs)在 SQLite WAL 事务中提交世代。同步、插件变更、策略编辑和裁决失败时，数据库回到上一次提交。读事务看到一致快照。保留世代元数据、裁决历史和当前世代各变体的事实及视图。历史世代的完整源码不在本地数据库长期留存，回看版本请用 Git 快照。

`pr` 在同一策略、插件和裁决快照下分别分析基准、候选版本，直接读取 Git 对象。它不切换分支，也不会用任意一侧覆盖当前工作区世代。两侧都使用基准提交的分析配置。仓库策略或分析配置变更时会单独列出审批要求，候选版本不能取消基准的受保护构建。`check --out` 在提交前生成报告，文件先在目标目录写入临时文件，逐个重命名替换。SQLite 事务和多个文件之间没有跨介质原子性保证。发布失败后可重新执行 `export`。

## 业务绑定的维护入口

- [业务配置](compiler/core/business.mjs)按变体和包围符号查找原始疑点，核对声明、完整候选集和证据。快照保留配置正文，独立于 L2 源码和事实。已提交世代从 `bindings_state` 和语言缓存恢复依据。不存在声明时保留旧版快照摘要。
- [预览与导入](compiler/ops/uncertainty/bindings.mjs)复用分析流程、[裁决机制](compiler/core/overlay.mjs)和历史。批量批准的撤销起点是同步重验之后，撤销不应复活旧结论。[归档恢复](compiler/ops/uncertainty/import.mjs)只核对当前已提交的事实。PR 分侧重验，候选不能提供新批准。
- [业务用例](compiler/eval/suites/business-bindings.mjs)覆盖读取、写入、候选、失效、撤销、策略、PR 和离线地图。[Saleor 验证脚本](compiler/test/validate-business.mjs)提供离线、146 文件和历史修复三种检查，见[实测报告](docs/business-validation.md)。
- [AI 提案](compiler/ops/uncertainty/generate.mjs)从已同步的 L2 提取[上下文](compiler/ai/context.mjs)。[两名分析者](compiler/ai/analysts.mjs)使用独立会话，[结果对比](compiler/ai/review.mjs)和业务声明检查均通过才发布建议。最近一次意见存于 `analysis_receipts`，有效关系仍只取自已有裁决。新源码优先完成静态同步和撤回，模型请求在事务外运行。
- [AI 验收](compiler/eval/suites/ai-bindings.mjs)和[监听与审批测试](compiler/test/ai-workflow.test.mjs)无需模型服务。[Saleor 223 处写入实验](docs/saleor-ai.md)分开记录候选检测与完整入图。修改上下文后须重新盲审受影响的样本，严禁仅替换摘要复用过期回答。

## 0.6.0 的回归入口

- [仓库工作流](.github/workflows/invaria.yml)在基准检出中分析候选 Git 对象。业务仓使用[独立模板](compiler/templates/consumer.yml)固定工具版本。[接入步骤](docs/gate/consumer.md)说明分支保护、审批、报告和离线演练。
- [历史回放](compiler/eval/suites/release-history.mjs)读取 0.6.0 版的 33 份静态 Git bundle。保留原策略和源码字节，不使用旧地图元数据。另两个依赖运行时验证的历史包未纳入静态套件。
- [上游样例](compiler/test/upstream.mjs)先核对原始源码与清单，再从 CLI 和 MCP 共用的命令总线调用分析。Rust 和 Saleor 的来源记录与许可证随原始文件保存。
- 旧的 Python 原型中，仍参与绑定的词法作用域和模块索引已放入[语言插件](compiler/plugins/builtin/languages/python/lib/)。旧的调用模拟与路由推断由语法锚点、插件和不确定性记录接替。地图所用的图标与许可证位于[静态资源目录](compiler/web/assets/)。

## 扩展时改哪里

| 任务 | 入口 | 验证 |
| --- | --- | --- |
| 添加命令 | `defineOp`、`defineCommand`、`compiler/commands/index.mjs` | CLI 和 MCP 的 Schema、错误和读写提示 |
| 扩展语言、框架或链接器 | [插件指南](docs/plugins.md)、[外部样例](examples/plugins/) | 插件启停、语义反例、增量与全量一致 |
| 修改架构判定 | `compiler/ops/l1` 及 `compiler/model` | 补充来源、作用域、路径、过期和回滚 |
| 修改展示 | `compiler/web` 和 `compiler/model/projection.mjs` | `npm run test:map`、`npm run test:map:eval` |
| 修改公共 IR | `compiler/core/schema.mjs`，执行 `node compiler/eval/schema.mjs` | 同步检查消费者、负例和[导出的定义](docs/schema-v3.json) |
| 修改评估 | `compiler/eval/manifest.json` 和对应 `suites` | [逐例审阅与内容指纹](docs/gate/README.md) |

根目录的 [invaria.json](invaria.json) 用工具检查自身的三项约束。操作模块不能直接导入其他操作，语言插件不能导入框架，内部 SQLite 接口由 `core/store.mjs` 持有。验收套件在临时副本内插入三处违反约束的改动，逐条确认检出。手工查看当前仓库可运行下面的命令。

```sh
node compiler/cli.mjs check --src compiler --init-from-repo
node compiler/cli.mjs findings --action block
node compiler/cli.mjs uncertainties --scope CROSS_BOUNDARY --limit 5
```

## 维护边界

- TypeScript、JavaScript、Python、SQL 以文件为解析单元。导出表面不变时停止向调用者传播。需要共享跨文件符号表的语言保守地按插件组重新解析。[查询缓存](compiler/core/cache.mjs)记录读取的输入及对应的耐久度，按反向索引传播文件和目录变动。框架对锚点或完整语言结果和导入声明做摘要，链接阶段按键重建提供方和使用方分组，输入变化才重跑对应链接器。`--full` 绕过缓存读。
- 每次同步仍会遍历选定目录、构造完整事实、运行 L1 和 L3。文件缓存不会把整轮分析变成与项目规模无关的常数开销。历史表随写入增大，当前版本没有按时间清理历史的后台任务。
- 语言插件只描述语法或可证明的绑定。外部方法、开放回调、未建模宏会保留为复核信息。今天的自检仍有跨模块复核项。不得通过删除难例、降低策略或虚构调用来消除这些提示。
- 自带插件以静态源码和锁文件内容参与缓存指纹。外部插件的入口文件或清单参与指纹，间接依赖变动时应更新入口或版本并重启常驻进程。
- 本地数据库只接受版本 3。0.7.0 的 v3 库在首次写事务中补表，0.6.0 等更早版本需单独初始化。请保留旧项目的源码和策略副本，并在新目录显式初始化。插件和规则的导入步骤见[使用说明](docs/usage.md)。
