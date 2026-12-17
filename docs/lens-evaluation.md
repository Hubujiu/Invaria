# 实体、实现与并发时序的交互评审

默认打开 [C · 时序](../index.html#saleor/lens/stock/c)，选中 T2 风险开始。选择 [T4 发生超卖](../index.html#saleor/lens/stock/c/risk~ABAB~3) 查看最终结果。在同一列上下对照请求、可用量和已占量，可以解释最后一件库存为什么会产生两张成功凭证。看分支时可切到 [A · 流程](../index.html#saleor/lens/stock/a/risk~ABAB~3)，追字段时可切到 [B · 实体](../index.html#saleor/lens/stock/b/risk~ABAB~3)。三版共享同一份实体、步骤和代码索引，切换视图保留当前调度与步号。

## 如何比较

以下为第二轮原型的专家走查。三版均从旧值写回、顺序 ABAB 开始，在 Chromium 的 1366 × 768 与 390 × 844 视口走相同五项任务。分数表达评审判断。未招募用户，未测量实际理解时间或主观负荷。

| 第二轮原型 | 正确完整 /40 | 上下文保持 /25 | 查证成本 /20 | 可读与键盘 /15 | 总分 /100 |
| --- | ---: | ---: | ---: | ---: | ---: |
| A · 流程 | 38 | 21 | 18 | 13 | **90** |
| B · 实体 | 38 | 22 | 20 | 12 | **92** |
| C · 时序 | 38 | 24 | 19 | 14 | **95** |

评审按四个维度综合给分，五项任务用于收集观察依据，未逐题计分。正确完整看核心结论、对象归属、证据与适用边界。上下文保持看能否辨认当前实体、关联步骤、返回后的场景与位置。查证成本看入口可见性、能否直达字段或源码行、是否需要反复查找。可读与键盘看层次、窄屏可达性、键盘操作和焦点恢复。任务未完成时，减少的操作不计为效率收益。

| 任务 | 需要说清或验证的内容 |
| --- | --- |
| 库存与表 | 从可用量进入库存实体，定位物理列，由表反查实体。放大、返回、关闭后，原来的步骤、滚动位置与键盘焦点仍可用。 |
| 竞争窗口与保护 | 指出第二个请求何时得到读数、何时过期、何时造成实际超卖。打开判断与写入行，核对修复的作用对象和原子边界。 |
| 六种调度 | 在相同顺序下对照旧值写回、条件扣减和事务内重读。解释原子读与原子减分开时的反例。 |
| 参数归属 | 从账号更新找回 `name` 与 `password` 的参数来源。识别虚拟实体，避免推断源码中存在对应类或表。 |
| 付款与收款 | 逐步说明 A、B 和中间层的状态，区分拒收、补偿、回执未知与成功。核对允许退款的条件。 |

### 直接观察

| 视图 | 1366 首屏 | 390 首屏 | 查看与记忆成本 |
| --- | --- | --- | --- |
| A | 流程、4 步时序、保护解释同屏，47 个可见按钮 | 先见完整判断与写入入口，时序需下滚 | 分支解释充分。对比付款前后的余额需要回看。 |
| B | 实体、流程、4 步时序同屏，55 个可见按钮 | 前置实体占用较多高度，需下滚看判断、写入和时序 | 查字段与表最方便。三栏同时展开，读者需要在更多并列信息间选择。 |
| C | 4 列时序与流程并排，余额、成功量和请求轨迹对齐，48 个可见按钮 | 4 步和状态行完整可见，完整流程在下方 | 最少需要记住上一时刻的值。节点细节靠选择查看，完整实体另开一层。 |

按钮统计仅计示例内容区。按视口与各滚动容器裁切后，至少 95% 面积可见且可见区域中心命中按钮才计入。步数按事件去重。按钮数量用于解释信息密度，不单独决定得分。

- 二轮桌面三版都能直接看到 ABAB 的交错区间、6 种调度和保护说明。查看判断或写回语句各需 1 次点击，深度 1。由库存属性进入表列需 2 次，再追到该列的定义共 3 次，最深 3 层。各条路线独立从初始视图计数，不含滚动。
- 走查包括跳回同一字段、浏览器前进后退、Tab 和 Shift+Tab 在弹窗内移动、Escape 返回、全部关闭后焦点与滚动恢复。检查了可访问名称和选中语义，尚未用实际读屏软件或真机验证。
- 三版正确完整均扣 2 分。二轮中收款人拒收与中间层登记待退款的关系容易被解读成两次独立提交，部分保护条件还需打开源码确认。

### 评审之后

保留二轮评分。交付版补充了收款回执和状态写入的调用边界，标出同一次调用中的多个业务事件。回执未知时 B 余额显示未知，不能当成零。真实 Saleor 的并发时序、参数投影和嵌套引用另做回归。修复了弹窗过滤误用背景实体，以及 390 宽度直接打开时序链接时所选事件落在首屏之外的问题。

## 如何核查结论

### 库存、调度与模型

[旧值写回](../index.html#saleor/lens/stock/c/risk~ABAB~3)只涉及一个 SKU、初始 1 件、A 和 B 各要 1 件，每个请求先读、再提交。同一字母的第一次出现是读，第二次是提交。ABAB 中双方都读到 1，A 先提交后，B 的旧读数过期。B 仍用它判断并写回 0，两个请求都成功。仅检查余额非负会漏掉这次超卖。

| 顺序 | 旧值写回 | 条件扣减 | 事务内重读 |
| --- | --- | --- | --- |
| AABB、BBAA | 1 次成功 | 1 次成功 | 1 次成功 |
| ABAB、ABBA、BAAB、BABA | 2 次成功，超卖 | 1 次成功 | 1 次成功 |

独立复跑 [Orbit Shop 存档](../vendor/orbit-evidence.json) 中三个提交，核对 18 条 SQLite 调度、72 个观察步骤及重试结果。风险版 `6443a500a` 有 4 条违规，修复版 `a82bf1a6e` 和基准版 `dba4fc461` 各 0 条。[条件更新](../index.html#saleor/lens/stock/c/fixed~ABAB~3!code~take)把余量判断放入写操作，并检查受影响行数。[SQLite 写事务](https://www.sqlite.org/lang_transaction.html)无法让事务开始前获得的旧值自动刷新。

TLC 对相同边界的两个配置独立复跑。Stale 触发 `NoOversell` 反例，生成 13 个状态，其中 12 个不同。Atomic 生成 19 个状态，其中 14 个不同，未发现违规。状态数与调度数口径不同。模型结果只适用于指定初值、请求数量、步长与不变量，无法覆盖任意并发、故障和重试。

[分步原子操作与比较交换](../examples/lens-atomic.mjs)是可控调度教学代码。单独的原子读取和原子减法之间仍可插入另一请求。CAS 在更新时核对预期值，冲突后重新检查。此处保护单个计数，不包含跨表操作。

### 真实项目与教学案例

- [Saleor 库存并发时序](../index.html#saleor/chain/checkout/allocate/race~race~1)使用固定版本 `b53cd6818` 的 [PostgreSQL 双连接记录](../vendor/saleor-locks.json) 与 [接口分支记录](../vendor/saleor-branches.json)。正常分配时实物数量保持 7，已分配量变为 2。预检后注入改写时，锁内可用 1 件，异常明细中的余量是 0。支付路径仍保留 2 件临时预留。锁探针与模拟网关均有实验边界。本次浏览器回归复核了记录、代码及业务节点的对应关系，未重新部署 Saleor 或接入真实资金。
- [库存分配请求](../index.html#saleor/chain/checkout/allocate!virtual~allocate~check_reservations)展示服务签名、默认值和不同调用点的实参。库存分配、预购分配、履约扣减三组共覆盖 10 个静态调用点，其中库存分配 4 个、预购分配 3 个、履约扣减 3 个。各组由人工选定业务含义，利用 [静态索引](../vendor/saleor-virtual.json) 追溯代码。另有 [账号更新](../index.html#saleor/lens/account/c) 教学示例，独立参数归组不改变源码。
- [支付补偿](../index.html#saleor/lens/payment/c/compensate~compensate~4)从 A 的 100 元扣去 30 元。明确拒收后进入待退款，单条记录只允许退回一次。若 B 已到账则完成转账。若回执未知，需核对原交易。[教学实现](../examples/lens-transfer.mjs)仅展示进程内单笔记录，跨服务仍需持久化、幂等与对账。

## 外部依据与反例

### 代码理解研究

| 可查证的工作 | 证据与局限 | 评审时观察什么 |
| --- | --- | --- |
| [Sillito 等，FSE 2006](https://doi.org/10.1145/1181775.1181779) · [作者稿](https://www.cs.ubc.ca/~murphy/papers/other/asking-answering-fse06.pdf) | 两项质性研究整理出 44 类问题，涉及定位起点、直接关系、相关子图和跨子图关系。 | 从库存直接进入字段及其读写方。只在追查支付后果时展开协调关系。 |
| [Code Bubbles，CHI 2010](https://cs.brown.edu/people/spr/codebubbles/CHI-final.pdf) | 20 名学生的两项缺陷定位和修改任务中，Code Bubbles 组与 Eclipse 组的平均导航时间分别为 3.5 和 11.6 分钟。参与者和任务范围有限。 | 记录重复查找、被迫切页与来回翻找。不能把论文的时间差外推到当前界面。 |
| [Bouraffa 等，ICSE 2023](https://ieeexplore.ieee.org/document/10172613) | 20 名开发者完成三项理解任务，画布和标签页在总体理解成绩上未见显著差异。导航和界面操作耗时有差异。 | 正确性、证据完整度和导航开销分开评估。大画布本身不加分。 |
| [Scanniello 等，12 项受控实验汇总](https://www.iris.unisa.it/retrieve/e2915b35-290e-8981-e053-6605fe0a83a3/EMSE_2018_gravino_risi.pdf) | 333 次观察中，贴近实现的设计模型有助于理解。仅描述问题领域的模型可能增加耗时。对象为 Java 和 UML，其他技术栈仍需另测。 | 虚拟实体必须能追到原始参数及实现。抽象解释与原表、锁或代码脱节时扣分。 |
| [CodeMap，Understanding Codebase like a Professional!](https://doi.org/10.1145/3794763.3794822) | 参与者反馈中也有初学者认为同时显示的信息过多。偏好不能直接代表任务表现。 | 首屏交代数量、角色和后果，长源文件与非当前调度按需展开。 |

### 可追溯的代码阅读

建议让一个实体复用一份说明。库存的“为什么”、时序里的余额、表结构和源码各自保留点击位置，打开同一实体并聚焦对应字段或动作。按需显示来源、版本和行号，返回后保留路径、顺序与选中时刻。以下为设计依据，文中工具均不构成应用的新运行依赖。

| 一手资料 | 可借鉴的设计 | 证据边界 |
| --- | --- | --- |
| [SCIP 协议](https://scip-code.org/docs.html) | 用符号标识、出现位置和关系组织定义、引用、实现。按标识反查引用，源码行号仅用于定位。 | 同名方法需要分清命名空间与声明者。Saleor 的实体方法和仓储服务都叫 `decrease_stock`，保护范围不同。 |
| [Joern 代码属性图](https://docs.joern.io/code-property-graph/) 与 [CPG 规范](https://cpg.joern.io/) | 将语法、控制流和引用建成不同的有向边。界面只给当前判断和直接去向，需要时再展开。 | 静态候选只能作为排查线索，无法独立证明一次调用或执行顺序。 |
| [Python AST 的函数签名与调用](https://docs.python.org/3/library/ast.html#ast.Call) 和 [Fowler 的参数对象重构](https://www.refactoring.com/catalog/introduceParameterObject.html) | 先按已解析的调用目标核实位置参数、关键字、默认值，再给具有同一业务用途的参数组命名。只在阅读层构造“虚拟实体”，分别链接形参与实参。 | 重构目录展示的是提取对象的设计思路。这里只借用归组方法，源码中可能并不存在 DTO 类、数据库表或运行时对象。不能据同名参数合并不同业务。 |
| Django 5.2 的 [Meta.db_table](https://docs.djangoproject.com/en/5.2/ref/models/options/#db-table)、[字段实现](https://github.com/django/django/blob/stable/5.2.x/django/db/models/fields/__init__.py) 和 [模型元数据](https://docs.djangoproject.com/en/5.2/ref/models/meta/) | 从声明类、字段名到 ORM 列名，核对自定义映射、继承和外键，再与指定快照的实际表结构对照。 | ORM 约定、迁移和实库回执是三种证据。声明映射不能独自证明部署已迁移，也不能用相似命名确认真实表。 |
| Django 5.2 的 [数据库表达式](https://docs.djangoproject.com/en/5.2/ref/models/expressions/#avoiding-race-conditions-using-f) | 给出本次写入受保护的位置，分别标出读数、条件、写入和提交。 | 数据库内减法可避免旧值覆盖，库存非负仍需条件更新、受保护的重读或其他有效约束。两个独立原子操作之间依然可能被插入。 |

扩展到其他技术栈时，[Prisma 的 `@map` 与 `@@map`](https://www.prisma.io/docs/orm/v7/prisma-schema/data-model/database-mapping) 也是字段与表的显式映射来源。无映射或多义时保留疑点，避免生成无法核实的跳转。优先利用项目现有的固定版本索引、源文件和实测记录，无需把整张代码图交给读者。

### 导航与回放

- [VS Code Peek](https://code.visualstudio.com/docs/editing/editingevolved#_peek) 将引用与定义放在当前位置，也支持打开完整编辑器。[WAI-ARIA 模态对话框模式](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/) 建议焦点进入弹窗、Tab 限定在窗内、Escape 关闭、焦点通常返回触发控件。返回上一项与关闭全部应可区分。
- [Microsoft CodeTour](https://github.com/microsoft/codetour/) 将步骤关联到文件和行。[CodeSee Function Maps](https://github.com/Codesee-io/vscode-functions) 支持在函数、类型、定义与引用间探索。这里可用一张实体说明承接从时序、字段和动作进入的不同定位信息。项目说明只提供交互先例。
- [Lamport 的 PlusCal 教程](https://lamport.azurewebsites.net/tla/tutorial/session6.html) 解释标签决定单步边界。[Spectacle](https://github.com/will62794/spectacle) 支持分享、重放与可视化 TLA+ 行为和反例。[CHESS](https://www.microsoft.com/en-us/research/wp-content/uploads/2016/02/osdi2008-CHESS.pdf) 提供系统化调度和复现的工程先例。每次展示覆盖数时应同时交代角色、初始条件、可交错边界与排除项。
- [AppMap](https://appmap.io/docs/reference/guides/using-appmap-diagrams.html) 将运行轨迹中的方法、SQL 与代码联系起来。[Lincheck](https://kotlinlang.org/docs/lincheck-getting-started.html) 提供并发交错和失败轨迹的调试先例。表达时区分运行记录、静态可达关系和模型反例。
- [AWS Saga 编排](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/saga-orchestration.html) 和 [事务发件箱](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html) 展示补偿、重试、消息重复与消费幂等各自解决的环节。支付已扣、收款未完成、处理中和最终补偿应分开表达。设计示例不能当作仓库中已验证的实现。

进一步验证可让真实读者按平衡顺序完成等难任务，记录答案准确率、完成时间、回看次数及 [NASA-TLX](https://www.nasa.gov/human-systems-integration-division/nasa-task-load-index-tlx/) 主观评分。自动化脚本的运行耗时不能代表人类理解时间。

## 复跑

在仓库根目录使用 Node.js 24 或更新版本。常规构建和单元测试沿用原项目命令。

```sh
npm run build
npm test
```

[浏览器走查脚本](../tests/lens-browser.py) 单独运行，应用本身无需安装 Playwright。可在独立 Python 环境中安装 `playwright`，再执行 `python -m playwright install chromium`。若系统已有 Chromium，可通过 `--chromium` 指定路径。

```sh
python tests/lens-browser.py --screenshots output/lens-review
python tests/lens-browser.py --url http://127.0.0.1:4173/
```

第一条只向浏览器提供构建好的 `index.html`，出现额外资源请求即失败。第二条用于已经运行的本地服务。脚本在桌面逐一选择 12 张图的 111 个节点并核对 117 条边，还在两种视口覆盖旧路径、真实库存 4 条时序的 21 个事件、三组虚拟请求、深链刷新、三版各 5 种实现 × 6 种顺序、两种账号输入、四种支付结果及弹窗导航。

独立复跑 SQLite 可在临时目录检出三个版本，保留原工作区。风险版预期返回 1 并报告四条违规。

```sh
node scripts/restore-demo.mjs
work=$(mktemp -d)
for branch in main fix/atomic-reserve refactor/reserve-stock
do
  git clone --quiet --no-local --branch "$branch" orbit-shop "$work/$branch"
  node "$work/$branch/checks/gate.mjs" --json
done
```

模型复跑另需 Java 和固定版 TLC。下载脚本校验 JAR 摘要。Stale 预期返回 1，Atomic 预期返回 0。

```sh
node scripts/get-tlc.mjs
node orbit-shop/checks/model.mjs Atomic --json
node orbit-shop/checks/model.mjs Stale --json
```
