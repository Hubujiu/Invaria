# Invaria 开发交接 · 2026-12-16

> 在新环境继续时，先读本文，再看 [提交订单的库存不足分支](index.html#saleor/chain/checkout/allocate/branch~short)。当前主线是把真实代码还原为业务有向图，能从业务结果追到实现、并发保护、数据和测试。用户优先关心功能与证据，暂缓多分辨率适配和视觉打磨。

主仓库为 [Hubujiu/Invaria](https://github.com/Hubujiu/Invaria)，分支 `main`。基础快照 `9f7e56b` 已含这轮业务图、Skill 和离线 HTML。`7da13e5` 增加了新环境的示例仓库恢复脚本，并固定会影响证据哈希的文件换行。`package.json` 仍标为 0.3.0。本轮的业务图改造尚未正式发版。

## 1. 换机后先跑起来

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

- 初次进入先解释项目用途、核心能力与模块，再按功能展开到节点、文件和代码。希望大仓库接手者能快速回答“做什么、为什么走这条路、改动影响什么”。界面不放自测题。
- 功能链路是允许汇合、重试和回环的有向图。失败、等待、补偿与提前返回要有独立节点和带条件的箭头。点开后能看到原始返回值或异常、转换过程、接口结果和持久状态。不同阶段可以产生同一个错误码。
- 业务图和事务视图分开。并发控制归到实际提供保护的实体方法、服务、局部块或数据库语句。分别核对对象身份、作用范围、锁的取得与释放、异常捕获及保存点。实体上的 `synchronized` 只说明相应监视器的范围，不能据此画出流程级数据库事务。
- 节点应能继续查入口参数、声明类与继承树、字段与库表映射、约束来自哪里、测试断言和 Lint / CI。允许反向追踪和收藏。区分静态候选、源代码证据、已有测试和实际运行记录。
- 审查以功能影响为入口。红色表示修改前和删除，绿色表示修改后和新增，黄色表示节点内部变化。逐层显示旧新输入输出、规则和代码 diff。只有新发现的竞态时展示交错时序，避免制造虚构的代码变化。

## 3. 当前能看到什么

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

[6 次 GraphQL 请求](vendor/saleor-branches.json) 在隔离的 PostgreSQL 15.20 上覆盖两种支付路径各自的成功、预检不足和预检通过后并发缺货。实验是单仓单规格，模拟网关、退款或撤销入口、通知及邮件，无实际资金动作。并发例中请求 2 件，另一个连接把数量改成 1 并提交。试分配返回的错误明细里 `available_quantity=0` 是实现写入的值，不能当成剩余库存。接口为 HTTP 200、`order=null`、`INSUFFICIENT_STOCK`。支付对象路径仍有 2 件临时预留。预购、支付失效、等待确认和退款中的节点有源码依据，这 6 次实验没有覆盖它们。

## 4. 接着改哪里

| 任务 | 文件 |
| --- | --- |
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

- 2026-12-16 已在新的 Windows 克隆验证恢复、连续运行两次恢复脚本和重建 HTML。Node 24.22.3、Python 3.12、Git 2.45.1。设置 `INVARIA_TEST_PYTHON` 为 Python 可执行文件的绝对路径，`INVARIA_TEST_WORKBENCH_ROOT` 为可选工作台项目目录。Invaria 测试 **120 通过，0 失败，0 跳过**。缺少可选依赖时，测试数或跳过数会有变化。
- [Saleor 已保存的另一组测试](vendor/saleor-quality-runs.json) 最近一轮为 **76 项中 72 通过、4 失败**，历史中 5 个参数化标识曾变动。尚未确定失败原因。此次换机仅验证 Demo 与已保存证据，没有重跑整套上游测试。
- 换机复扫 4,397 个源文件、22,956 个方法，PostgreSQL 快照 138 张表，其中 137 张能映射 ORM，3 个外键引用未解析。187 个方法来自 70 个可展示声明类。并行扫描和缓存已接入，单独的小库分析加速有限。当前 Java 索引能识别增强 for 中 `Checkout.submit → Stock.reserve` 的调用。匿名回调与动态派发仍需人工核对。
- **下一步优先补业务图回归测试**。为 12 张图、两种缺货出口、跨支付路径误跳、回环重复经过、分支切换到方法或事务后再返回、补丁命中异常行写自动测试。最新加入的预购和支付分支还需要逐条做浏览器交互复核。新增实测时单列场景和证据。
- **再验证跨项目复用**。用 Java 样例生成第二份可编辑图，确保实例锁只出现在实体操作详情中。为 `scan.py`、`lookup.py` 和 `check_graph.py` 补端到端测试。现有 Java 和表结构单元测试已提交。独立试用的临时图和缓存未纳入 Git。
- **发包前**更新 [打包脚本](scripts/distribute.py)，纳入 `skills/invaria-flow/` 和 `examples/stock-java/` 的嵌套文件，再解压验证。当前不要用旧 ZIP 迁移。长期效果仍要用新接手者能否定位变化、解释反例、补齐回归条件来验证。
