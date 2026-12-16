# Invaria 开发交接 · 2026-12-16

> **当前主线是可复用的 [invaria-flow](skills/invaria-flow/SKILL.md) 和 [多仓库图纸](atlas.html)。** 先读 [使用与验证](model/atlas.md)，再看 [售票 PR](atlas.html#pr)、[购票流程](atlas.html#flow?f=counter.py%3A%3Apurchase) 和 [修复对照](atlas.html?project=fix#pr)。Saleor 与 orbit-shop 保留作深度验证。

用户已经明确第一层选功能与模块的双向连线，第二层选包含失败、缺失、重复、等待等出口的完整业务流程。默认显示与当前操作有关的上下文，按需查实现、测试和证据。架构与行为优先，可读性辅助。由程序维护源码事实，agent 只补有依据的释义。团队协作中由主负责人定标准、派发任务并整体验收，具体排错和日志留在各分工内。

主仓库为 [Hubujiu/Invaria](https://github.com/Hubujiu/Invaria)，上游分支 `main`。本次开发从交接提交 `9c2296a` 继续，开发工作区分支为 `work`。前一版 `7da13e5` 已包含示例仓库恢复脚本，并固定会影响证据哈希的文件换行。`package.json` 仍标为 0.3.0。本轮的业务图改造尚未正式发版。

## 1. 换机后先跑起来

### 多仓库图纸

[Tree-sitter 迁移](model/atlas-tree-sitter.md)统一了通用解析和 Java 声明索引。试读[库存预留](atlas.html?project=stock#flow?f=Stock.java%3A%3AStock.reserve)，检查两个实例同步方法及未持锁的调用方。Java、Rust、C# 和通用模式需先[安装固定语法包](skills/invaria-flow/references/universal.md)。只查 Python 仍可用标准库。Java 的 `native` 兼容声明入口也使用语法树，分析前请重建旧索引。

完整合集在根目录 `atlas.html`。单独打开无需服务。核心的六个 Python 视图用 Git 和 Python 3.12 即可离线重建。示例仓库随 [借书 bundle](vendor/pocket-library.bundle)、[售票 bundle](vendor/ticket-office.bundle) 和 [回收站 bundle](vendor/rough-service.bundle) 提供，临时恢复，不改现有工作区。

```sh
python -B -X utf8 scripts/build-atlas.py --core
python -B -X utf8 scripts/build-atlas.py --core --verify
python -B -X utf8 skills/invaria-flow/scripts/analyze.py examples/rough-python --out output/first-map
```

完整十二个视图另需固定版本的解析器和检查器。按 [分析指南](model/atlas.md) 配置后运行 `scripts/build-atlas.py --everystate /path/to/everystate`，再加 `--verify` 核验。变更复核完成后，用 `python -B -X utf8 scripts/atlas-lock.py --write` 更新输入与图纸指纹。日常查改动可运行 `npm run atlas:check`。打包用 `python -B -X utf8 scripts/package-atlas.py`。轻量图纸和完整包会在写出前复核实际交付字节与锁。请从模板和分析源重建，避免直接改生成页。

### 现有工作台

只看 Demo 时直接用现代 Chrome 或 Edge 打开 [index.html](index.html)。完整开发环境需要 Git 和 Node.js 24+，没有 npm 依赖需要安装。以下命令适用于新目录，已经克隆的环境从项目根目录执行第 3 行即可。

```sh
git clone https://github.com/Hubujiu/Invaria.git
cd Invaria
node scripts/restore-demo.mjs --saleor
node scripts/build.mjs
npm test
npm start
```

默认入口为 [项目全景](http://127.0.0.1:4173/)。端口占用时按终端输出替换端口。Windows 还可双击 `start.cmd`。只运行 Invaria 的测试请用 `npm test`，避免让 Node 在下载的第三方仓库中递归发现测试。

| 路径 | 恢复方式与用途 |
| --- | --- |
| `orbit-shop/` | [恢复脚本](scripts/restore-demo.mjs) 从 [Git bundle](vendor/orbit-shop.bundle) 还原 8 个本地分支。main 为 `dba4fc46`。无网络时去掉 `--saleor` 即可单独恢复。 |
| `output/sources/saleor/` | `--saleor` 从上游拉取 [b53cd6818e1bfa31037f27285a248bd89aa1dd06](https://github.com/saleor/saleor/tree/b53cd6818e1bfa31037f27285a248bd89aa1dd06) 和 81 个提交的浅历史。不要用上游最新 main 替代固定版本。 |
| `skills/invaria-flow/` | Skill 和脚本随本仓库同步。新会话可显式指定 [SKILL.md](skills/invaria-flow/SKILL.md)。要通过 `$invaria-flow` 调用，可将整个目录复制到新环境的 `$CODEX_HOME/skills/invaria-flow`，默认是 `~/.codex/skills/invaria-flow`。先核对是否已有个人改动。 |
| `local-api-workbench` | 可选的外部项目。旧环境放在 Invaria 的同级目录。按 [数据库接入](model/workbench.md) 设置 `INVARIA_WORKBENCH_ROOT`。随附 [SQLite 示例](vendor/saleor-demo.sqlite) 是空库，独立运行不需要用户的数据库或账号。 |

脚本仅创建缺失的示例仓库，已有目录保留原状，提交号不同时提示检查。主项目 Git 不包含上述两个工作目录、虚拟环境、浏览器本地收藏或批注、开发缓存及旧版 `Invaria-demo.zip`。换机以本仓库的源文件和 HTML 为准。不要把本地凭据、用户数据库、缓存、外部项目改动或旧压缩包提交进来。

## 2. 用户已经确定的产品规则

- 从项目用途和用户动作开始。功能和模块之间的关联、控制流上的先后顺序、PR 中的影响路径分别表达。真实隐式返回仍是节点，遗漏处理用悬空标记，候选不得伪装成实测。
- 优先检查业务出口、跨层依赖、依赖环和并发不变量。规则由项目显式声明，缺少规则时仅展示结构。变更先看功能和直接邻居。读者可以在一屏内查新旧条件和未改动的调用者。
- 可复核性由重新分析、文件指纹、标签校验、版本化模型、回归和浏览器测试维护。代理可以翻译和解释，不能自行补写程序没有提取到的边、返回、证明或运行结果。

- 初次进入先解释项目用途、核心能力与模块，再按功能展开到节点、文件和代码。希望大仓库接手者能快速回答“做什么、为什么走这条路、改动影响什么”。界面不放自测题。
- 功能链路是允许汇合、重试和回环的有向图。失败、等待、补偿与提前返回要有独立节点和带条件的箭头。点开后能看到原始返回值或异常、转换过程、接口结果和持久状态。不同阶段可以产生同一个错误码。
- 业务图和事务视图分开。并发控制归到实际提供保护的实体方法、服务、局部块或数据库语句。分别核对对象身份、作用范围、锁的取得与释放、异常捕获及保存点。实体上的 `synchronized` 只说明相应监视器的范围，不能据此画出流程级数据库事务。
- 节点应能继续查入口参数、声明类与继承树、字段与库表映射、约束来自哪里、测试断言和 Lint / CI。允许反向追踪和收藏。区分静态候选、源代码证据、已有测试和实际运行记录。
- 审查以功能影响为入口。红色表示修改前和删除，绿色表示修改后和新增，黄色表示节点内部变化。逐层显示旧新输入输出、规则和代码 diff。只有新发现的竞态时展示交错时序，避免制造虚构的代码变化。

## 3. 原有工作台和证据

12 张业务图共 111 个节点、117 条有向边。提交订单图含 31 个节点、38 条边、12 个分流点和 9 个终点。业务节点与条件经人工核对，程序负责静态索引、结构和来源校验。还不能从任意仓库一键恢复完整业务语义。

| 建议查看 | 已完成的内容 |
| --- | --- |
| [发布商品](http://127.0.0.1:4173/#saleor/chain/publish/productInput) | 从接口参数追到 Product、名称长度、声明父类、物理列、测试和静态规则。 |
| [库存预检失败](http://127.0.0.1:4173/#saleor/chain/checkout/checkoutTotal/branch~earlyShort) 与 [分配时缺货](http://127.0.0.1:4173/#saleor/chain/checkout/allocate/branch~short) | 预检失败不进入分配。分配时不足会返回缺额清单与空分配列表，抛出 `InsufficientStock`，再映射到 GraphQL 错误。 |
| [支付对象路径实测](http://127.0.0.1:4173/#saleor/chain/checkout/allocate/branch~short~payment-race~13~payment) | 选择情景后逐步回放，查请求前后的库存、订单和临时预留。可从分支继续看方法、测试及事务。 |
| [库存方法与并发](http://127.0.0.1:4173/#saleor/entities/Stock~methods~allocate) 与 [事务和锁](http://127.0.0.1:4173/#saleor/chain/checkout/allocate/tx~transaction~create~evidence) | 区分仓储服务、实体同名方法、调用者的外层事务、保存点和实测行锁。 |
| [循环示意](http://127.0.0.1:4173/#saleor/chain/prices/priceEvent/branch~nextBatch~two-batches~5) | 价格任务有真实回边。两批后退出是示意序列，保留同一节点的多次经过位置。 |
| [变更审查](http://127.0.0.1:4173/#saleor/reviews) | 可从补丁定位受影响步骤。命中已绑定的条件或错误处理行时，可跳到分支查原因。关联位置还需要人复核。 |

**Saleor 的具体实现**。下单调用 `warehouse.management.allocate_stocks`，成功时写入 Allocation、增加 `Stock.quantity_allocated`，没有直接扣减 `Stock.quantity`。装饰器和行锁在仓储服务，`Stock.decrease_stock()` 是另一个方法。履约服务也有同名函数。预购服务还要核对规格渠道配置及全局额度。不要为了迎合示例把它们合成一个实体方法。

[6 次 GraphQL 请求](vendor/saleor-branches.json) 在隔离的 PostgreSQL 15.20 上覆盖两种支付路径各自的成功、预检不足和预检通过后并发缺货。实验是单仓单规格，模拟网关、退款或撤销入口、通知及邮件，无实际资金动作。并发例中请求 2 件，另一个连接把数量改成 1 并提交。试分配返回的错误明细里 `available_quantity=0` 是实现写入的值，不能当成剩余库存。接口为 HTTP 200、`order=null`、`INSUFFICIENT_STOCK`。支付对象路径仍有 2 件临时预留。另有 [16 次隔离请求](vendor/saleor-checkout-exits.json) 覆盖预购、支付失效、等待确认、退款中和入口提前退出等情况。合计 22 条路径覆盖当前建模的边，真实项目仍有未建模行为。

## 4. 接着改哪里

| 任务 | 文件 |
| --- | --- |
| 自动分析入口与版本校验 | [命令](skills/invaria-flow/scripts/analyze.py)、[源码快照](skills/invaria-flow/scripts/source_snapshot.py)、[事实校验](skills/invaria-flow/scripts/collect_facts.py)、[分层与调用关系](skills/invaria-flow/scripts/architecture.py) |
| 功能入口和请求结果 | [原生适配](skills/invaria-flow/references/native-facts.md)、[HTTP 对照](model/interface-benchmark.md)、[分层原则](skills/invaria-flow/references/architecture.md) |
| 同一地址背后的业务 | [GraphQL 范围](skills/invaria-flow/references/graphql.md)、[静态声明与契约计分](model/graphql-benchmark.md)、[烘焙店](examples/rough-graphql/README.md) |
| 图纸与审查 | [模板](skills/invaria-flow/templates/atlas.html)、[业务视图投影](skills/invaria-flow/scripts/flow_view.py)、[PR 对照](skills/invaria-flow/scripts/pr_context.py)、[合集构建](scripts/build-atlas.py) |
| 人工核对与并发模型 | [借书范例](examples/pocket-library/)、[并发模型](skills/invaria-flow/references/formal.md)、[分支评测](model/atlas-benchmark.md) |
| 修改业务图、证据和回环 | [提交订单及操作归属](model/flows.mjs)、[其他链路](model/flow-catalog.mjs)、[图与场景校验](lib/flow-graph.mjs) |
| 图上交互、详情、URL 与测试 | [业务图](ui/business.js)、[分支详情](ui/branch-details.js)、[方法](ui/methods.js)、[切换详情](ui/domain.js)、[实体](ui/entities.js)、[测试](ui/quality.js) |
| 按变更行反查业务分支 | [反向索引](lib/domain-impact.mjs)、[关联入口](ui/linked-impact.js)、[交接单](lib/handoff.mjs) |
| 实验和构建 | [请求实验](scripts/prove-branches.py)、[锁实验](scripts/prove-locks.py)、[证据绑定](scripts/domain-data.mjs)、[证据复现指南](model/evidence.md) |
| 可复用 Skill | [静态索引与数据库](skills/invaria-flow/references/indexing.md)、[图格式](skills/invaria-flow/references/graph.md)、[可编辑示例](examples/checkout.flow.json)、[Mermaid](examples/checkout.mmd)、[Java 实例锁样例](examples/stock-java/) |

### 重建分析结果

普通 UI 修改只需执行 `node scripts/build.mjs`，不要直接改生成的 `index.html`。更新分析器或重新核对完整索引时，使用 Python 3.12 标准库。下列命令从项目根目录运行。`--mermaid` 的输出文件要求不存在，重复检查可去掉此参数。

```sh
python -B -X utf8 skills/invaria-flow/scripts/scan.py output/sources/saleor --schema vendor/saleor-postgres.json.gz --orm vendor/saleor-entities.json.gz --out output/flow --cache output/flow-cache --jobs 6
python -B -X utf8 skills/invaria-flow/scripts/lookup.py output/flow saleor.warehouse.management.allocate_stocks --depth 1
python -B -X utf8 skills/invaria-flow/scripts/check_graph.py examples/checkout.flow.json --repo output/sources/saleor --index output/flow --mermaid output/checkout.mmd
```

若确实改了扫描器或方法索引构建逻辑，再用以下命令更新绑定到提交的产物。新增代码引用要重跑 `index-evidence.mjs`。遇到哈希不符应核对输入和对应的实验，保留校验。

```sh
python -B -X utf8 scripts/index-behavior.py output/flow
node scripts/index-evidence.mjs
node scripts/build.mjs
npm test
```

## 5. 验证记录和下一步

### 多仓库验收

- Java 的独立语法验收用 `node tests/java-reference.acceptance.mjs`，附加固定的 Petclinic 仓库路径可扩展到 10 个文件。设置 `INVARIA_TEST_JAVA` 为 JDK 21 的 java 绝对路径可重新计算参考值。检查局部保护范围、正常返回、异常恢复和继续抛出与重载两侧用 `node tests/java-guards.browser.mjs atlas.html`。
- [语法复测记录](model/atlas-tree-sitter.md)区分了独立参考、盲样和修正后回归。继续扩展时，重载的源码残缺、导出重赋值、回调遮蔽和类型转换都应有负例。在没有证据确定调用目标时保留候选，不能从中推出持锁、事务或真实调用路径。

先检查[烘焙店两处同名查询](atlas.html?project=graphql#operations?s=lotCount)、[借书八个场景](atlas.html?project=library#flow?f=desk.py%3A%3Aborrow)、[收件接口到分类的两次调用](atlas.html?project=service#pr?paths=1)和[售票遗漏](atlas.html#flow?f=counter.py%3A%3Apurchase)。借书接入的是对应提交的外部回执。签入的 17 个场景含 70 个观测事件，不能将两次观测之间的所有静态边视为实测。

- 2026-12-16 在 Linux、Node.js 24.22.3 和 Python 3.12.14 上重建工作台与十二个视图。固定的额外解析器、everystate、浏览器和上游源码副本均可用时，`npm test` **350 项通过，0 失败，0 跳过**。基础六图、完整十二图分别重建并用 `--verify` 核对。合集的 102 项输入和 HTML 另由 `npm run atlas:check` 复核。
- `npm run test:browser` 在合集核对 153 次流程和 504 条连线，另验借书回执与原有工作台。MDN 图书馆和 Saleor 变更页分别核对 51、87 次流程。当前云环境的 Chromium 限制直接访问 `file://`，验收采用隔离的本机回环页面，未访问外部服务。大仓按需解压的浏览器要求与测量范围见[大图加载验收](model/atlas-performance.md)。
- 审查真实 PR 请用[订单金额变更的固定命令](model/atlas.md)。`--focus-pr` 将 22,875 个函数收至 87 个，先列 3 个业务变更，保留 9 个测试或辅助定义及其他未归属的行。`node tests/atlas-saleor.acceptance.mjs output/saleor-20058` 用独立记录的 Git 行号和内容校验展示。
- 在 Saleor 工作台固定提交 `b53cd681` 上，自动分析取得 7 个 Django 局部路由及 4,505 个静态候选。[GraphQL 对照](model/graphql-benchmark.md) 从 26 份声明文件找到 449 个公开字段。440 条带包装标记。装配、声明与方法分别可查，未把框架关系当成调用或实测。工作台的人工业务图另有独立核对。
- `python -B scripts/replay-roast.py` 校验 9 份烘焙店源码与回执。隔离 Graphene 2.1.9 已复演 12 次进程内请求。签入的图纸展示静态声明，未运行 Django 路由。通过 `node tests/graphql.browser.mjs atlas.html` 与 `node tests/graphql.browser.mjs output/saleor-full` 分别核对小图和分段全仓。
- 自己分析 Skill 时以 `skills/invaria-flow` 为仓库目录，使用 `--python-root scripts --entry scripts/analyze.py::main` 可把嵌套脚本目录作为导入根。不执行被分析仓库的入口。同名候选和不可确认的实例方法保留为诊断。
- [分层对照](tests/layer-coverage.test.mjs) 验证仅移动目录、移动目标或新增未归层调用时，旧违规不可自动宣告修复。[并发对照](tests/formal-scope.test.mjs) 验证登记表唯一仍可能重复入账。分支缺口、结构违规、模型反例和运行证据必须分别标注。

### 环境与历史验证

- 2026-12-16 已在新的 Windows 克隆验证恢复、连续运行两次恢复脚本和重建 HTML。Node 24.22.3、Python 3.12、Git 2.45.1。设置 `INVARIA_TEST_PYTHON` 为 Python 可执行文件的绝对路径，`INVARIA_TEST_WORKBENCH_ROOT` 为可选工作台项目目录。Invaria 测试 **120 通过，0 失败，0 跳过**。缺少可选依赖时，测试数或跳过数会有变化。
- Linux 环境已恢复主工作台、Python 3.12、Node.js 24、Java 21 和隔离 PostgreSQL 15.20。可选外部工作台独立配置。原有 12 张图、支付路径、预购分支、重复经过、补丁反查、Java 实例监视器和静态工具链已增加回归。
- [Saleor 选定用例](vendor/saleor-quality-runs.json) 此次 76 项全部通过，保留 Windows 上 72 通过、4 失败的历史。[24 个独立排序实验](vendor/saleor-ordering.json) 中 6 个特设对照复现差异，不能据此断定历史失败的唯一成因。
- [分支评测](model/atlas-benchmark.md) 与 [接口复测](model/interface-benchmark.md) 分别记录匹配位置、候选、确定性证据、反例、漏报和投影覆盖。新增仓库时先固定可观察结果及反例，再比较原生和通用前端。优先解决会让图纸说错话的问题。普通 `npm test` 会核验合集的核心视图、模板和示例快照。可选依赖会影响可运行的测试数量。
- 下一轮优先用未见的真实变更验证跨进程通信、动态分派与异常传播。保留每次失败的输入和适用边界，避免把样本成绩写成普遍准确率。
