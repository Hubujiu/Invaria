# Invaria v3 开发交接

当前分支为 `work`，包版本 `0.7.0`，协议和存储版本为 3。请先看[分阶段设计与三层缺口](docs/architecture-0.7.md)、[模型接入](docs/ai-provider.md)、[Saleor 实验](docs/saleor-ai.md)、[新项目验证](docs/django-validation.md)和[验收流程](docs/gate/README.md)。[P0 业务绑定](docs/business-bindings.md)和 P1.1 到 P1.5 已完成。

## 2026-12-22 换环境复现与本轮进展

1. 拉取并核对 `work` 的交接提交 `741871be6a40e28b0c2f34aca3f0c33d49de808f`，重新安装依赖和取得 Saleor 源码。交接版本 `npm run verify:all` 通过 295 项测试和 22 套件 204 例。新环境生成的[评分](docs/gate/evidence/saleor-ai.json)和[待审声明](docs/gate/evidence/saleor-bindings.json)与交接归档逐字节一致。[原始离线表](docs/gate/evidence/saleor-223.html)保留原来的模型目标口径。
2. 管理器变更实验原有 17 处写、16 处读。[旧记录](docs/gate/evidence/saleor-stock-drift.json)中 7 处求值失去直接归因。[当前记录](docs/gate/evidence/saleor-stock-reviewed.json)在全部 33 个位置保留独立疑点，7 处中有 5 个迭代、1 个布尔判断、1 个列表转换。两路对这 7 处全部弃权。增量与全量相同，还原后事实摘要一致。
3. 在同一个原始样本中，现可跟踪 5 个 `EventPayload` 写入到逻辑文件存储。两路重新分析这 5 份更新的证据，均保留部分候选。配置变更时，5 个模拟部分裁决全部失效，模型故障和恢复源码都未使它们复活。
4. 原样本外新增 28 个同文件继承模型的调用，单独试分析命中 14 处可能写入和 14 处无写入。另取 8 个 Django 项目的 237 个调用位置，按独立源码清单统计漏项。[跨项目核对表](docs/gate/evidence/django-review.html)可离线查看明确漏判、目标多报、漏报及未决。最后一组留出的 21 处写入，初次只识别了 8 处。补入两个模型文件后识别了 14 处，新增的 6 处都漏掉了信号触发的历史表写入。不可把原清单的命中率外推。
5. [指令复测](docs/django-validation.md#只改指令能否避免漏判)针对遗漏其他资源的情况，保留权限与审计组的完整接收链，重新分析全部 6 份上下文。1 处明确漏判转为弃权，写入命中仍为 4/33。另将 Saleor 的 23 份上下文全部交给独立会话重新作答，冻结[新指令下的 46 份回答](compiler/test/saleor/prompt-answers.json)。[复测各组分数](docs/gate/evidence/saleor-prompt.json)与默认回放一致。
6. 独立抽取 [Django 5.2.20 的 31 处存储字段声明](docs/django-validation.md#django-框架的存储字段)。其中 27 处指向本文件模块级创建的存储实例，L2 关联的 17 处与独立 AI 标注一致，另 10 处受条件定义、字段子类或工厂影响。标注仍待人工复核。此项只评估声明归因，不计入写入命中数。

### 已完成的流程

- **P1.1 和 P1.2** 从已提交的 L2 快照提取疑点上下文。保留源码、参数、符号、上游与下游证据。先用 `bindings context` 检查输入，再用 `bindings generate` 生成候选。手工声明和 AI 建议共用 `invaria.bindings.json`。
- **P1.3** 两个独立会话对同一份证据分别作答，互相看不到答案。通过 `bindings reviews` 查两份意见，通过 `bindings preview` 检查变更，按世代和摘要显式 `bindings import`。完整写入和开放候选集的完整声明须人工批准。L1 只叠加有效裁决，L3 沿用归因、假设和候选展示，L2 静态结论保持独立。
- **P1.4** 普通同步先让旧依据失效。`sync`、`check`、`watch` 加 `--reanalyze` 后才会对变化的依据重新调用模型。分析失败、分歧、弃权、无写入意见均不能恢复旧批准。新增疑点仍需首次生成。分页时 `nextOffset` 可能为 0，缺少该字段才是末页。写入配置后先同步或预览导入，跨世代用确定的 ID 接续。
- **P1.5** Python 解析器和 Django 插件处理可证明的查询构造、锁选项、求值读取、删除、管理器和返回值。覆盖方法、重绑定与不明接收者保留疑点。生产代码不读取测试标签。并行开发和交叉复核已完成，包括旧裁决恢复、上下文漂移、写入冲突与分页漏项。

### 当前结果与限制

- 固定提交 `b53cd6818e1bfa31037f27285a248bd89aa1dd06`，排除测试、迁移后共 1,145 个 Python 文件。原始清单 223 处均按位置匹配，4 个疑点 ID 发生变化。全库静态疑点 26,919，门禁为 `review`。原清单待复核的 23 处和新识别的 28 处合计 51 个跨边界潜在写入。
- [独立源码复核](docs/saleor-reference.md)给出 24 处可能写入、199 处无写入。L2 判明 200 处，含 18 处写入。对其余 23 处取得 46 份独立回答，生成 [6 条声明](docs/gate/evidence/saleor-resource-bindings.json)。静态与两路一致意见共命中 24/24 个位置、29/29 个已知资源对，明确误报 0、明确漏判 0。模拟批准后完整入图 **19/24 个位置、19/29 个资源对**。5 个位置各缺模型和文件两条确定边，实际后端与其他作用尚未证实。17 处无写入意见仍待审。
- [当前评分与三种变更实验](docs/gate/evidence/saleor-resources.json)还包括移除保存、增加写入，以及配置改为动态调用。实验只在临时目录模拟批准，未运行 Saleor、连接业务数据库、访问实际存储或修改上游检出。
- [真实版本往返](docs/saleor-ai.md#真实版本往返)涉及 174 个文件路径的变更。在临时目录恢复原版本后，5 个已失效的部分裁决维持过期，未自动恢复批准。
- 旧环境的 SQLite、模型配置、密钥和 `output/` 不随 Git 迁移。默认评测重建静态快照并核对上下文后回放冻结回答，复用 18 对不变的意见，另外 5 对见[存储意见](compiler/test/saleor/storage-answers.json)。另加 `--prompt-replay` 可验证新指令下的整轮复测。两轮新意见均来自隔离的 AI 会话，未调用真实远程模型 API。上下文变化时重新独立分析受影响的位置，不得只更换摘要。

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
npm run test:saleor-ai -- --saleor "$SALEOR" --out output/saleor-resources.json --bindings-out output/saleor-resource-bindings.json
npm run test:saleor-ai -- --saleor "$SALEOR" --prompt-replay --out output/saleor-prompt.json --bindings-out output/saleor-prompt-bindings.json
npm run test:saleor-stock -- --saleor "$SALEOR" --full --out output/saleor-stock-reviewed.json
cmp docs/gate/evidence/saleor-resources.json output/saleor-resources.json
cmp docs/gate/evidence/saleor-resource-bindings.json output/saleor-resource-bindings.json
cmp docs/gate/evidence/saleor-prompt.json output/saleor-prompt.json
cmp docs/gate/evidence/saleor-prompt-bindings.json output/saleor-prompt-bindings.json
cmp docs/gate/evidence/saleor-stock-reviewed.json output/saleor-stock-reviewed.json
```

历史复现请在原交接提交上运行当时的命令。当前另有[锁定依赖的文件写入核验](docs/saleor-reference.md#文件写入的独立核验)和[跨项目检出与回放](docs/django-validation.md#复现)。以上命令默认无需模型服务。

只有需要重新调用模型且获准处理该源码时，按[提供方说明](docs/ai-provider.md)设置 `INVARIA_AI_PROPOSER`、`INVARIA_AI_REVIEWER`，另存 `--live` 结果。不要把提供方设置放入业务项目。两路独立请求可以使用不同模型。

### 核验与后续工作

- 在根目录运行 `npm run verify:all`。本轮通过 433 项测试，未跳过任何一项。验收覆盖 23 个套件、210 个用例，保留交接版本原有的 204 例，新增[文件与数据库双目标、缺失依据和失效](compiler/eval/suites/django-resources.mjs)等 6 例。详见[验收记录与超预算项](docs/gate/README.md)。先生成候选并逐例比较，勿先用 `eval:record` 覆盖归档。
- 下一步优先按[未匹配位置](docs/django-validation.md#哪些地方会出错)检验跨文件继承、模型工厂和运行时注册，保留原始分母，分别报告误报、漏判、未决和错误目标。模型意见与源码标注可能有共同偏差，仍需独立人工核验。
- 文件存储的部署变体、实际后端、资源所有者和授权入口仍需可信证据。L3 不能把未知分支或部分候选并入已确认路径。继续沿用现有声明、裁决、失效和复核机制，不默认批准或关闭风险。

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
