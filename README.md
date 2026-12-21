# Invaria · 架构规范编译器

**订单可以申请预留，只有库存中心可以改库存。** 仓库里只需一份[架构规则](examples/polyglot/hybrid/invaria.json)，声明模块边界、库存绑定、所有者和公开入口。源码适配器取证，架构层检查并折叠内部调用，地图、PR 对比和 Agent 导航读取同一份模型。检查过程可断网运行，不需要大模型。

[运行指南](docs/gate/README.md) · [分派、宏、反射与数据库](docs/gate/boundaries.md) · [适配能力](docs/gate/interop.md) · [开发适配器](docs/gate/adapters.md) · [业务仓 CI](docs/gate/consumer.md) · [核对 GitHub 合并保护](scripts/github/README.md) · [生产与 MCP](docs/gate/production.md) · [验收记录](docs/gate/verification.md) · [AEL 与 Codebase Memory 实测](docs/gate/comparison.md) · [构建发行包](docs/gate/release.md)

**0.6.0** 增加依赖约束、公开签名和[可核验的业务测试](docs/gate/contracts.md)。按[跨语言示例](#跑真实的跨语言路径)安装分析器，运行 `npm run demo:contracts` 后打开 `output/contracts/retry/index.html`，可以看到删除防重复扣库存逻辑后，库存为何从 12 减到 6。原生构建示例中，同一条预留操作在默认构建上剩 9 件，在快速构建上只剩 8 件。[查看签名结果与对应 PR](docs/gate/evidence/contract-fast.png)。运行[版本同步测评](docs/gate/eval.md)可查看正常、越权和证据不足三类结果，以及实际 CLI 与 MCP 导航成本。[事务回滚](docs/gate/evidence/eval-database.png)把越权写入行、执行过的 SQL 和最终余额放在一起。

<!-- invaria:eval -->

Invaria 0.6.0 的 1520 项测评结果符合预期。正确拦截违规和要求复核也计入通过。

<!-- /invaria:eval -->

打开完整版根目录的 `Invaria-16.html`，或在源码仓库[安装完整验收依赖](#覆盖与复验)并完成 `npm run verify:all` 后打开 `output/Invaria-16.html`。可以切换 34 个 Git 项目、220 份场景地图，在业务说明、源码位置、PR 差异与 Agent 片段间下钻。

生成审阅页时，请用 **Node.js 24.22.3** 完成上述验收，再在 Git 源码仓运行 `node scripts/review/build.mjs`，打开 `output/Invaria-review.html`。用同一个离线页面切换[库存绕写的 PR](docs/gate/evidence/review-pr.png)、全景地图、测评看板和[实测对照](docs/gate/evidence/review-stats.png)。浏览器若限制直接打开本地文件，运行 `node scripts/review/serve.mjs output/Invaria-review.html`，在同一台电脑打开终端打印的地址。[本机查看、导出和复验](scripts/review/README.md)

[实测终端导航成本](scripts/releases/0.6.0/README.md)覆盖十六语言仓库的 13 个库存入口。从业务词开始查一次，计入两条命令和原始输出，中位数是 314 Token。批发预留路径从 Rust 进入 C++，最终在 C 扣减库存，共读 3 份源码片段，用 328 Token。逐一查询全部 13 条路径会超过直接读一次该仓库的 2,663 Token。

![五语言链路的写入路径与实际来源](docs/gate/evidence/hybrid-path.png)

## 用 TypeScript 快速验证

需要 Node.js 24 和 Git。源码用 [`codex/invaria-0.6.0`](https://github.com/Hubujiu/Invaria/tree/codex/invaria-0.6.0) 分支或对应的受审提交。新克隆可直接用 `git clone --branch codex/invaria-0.6.0 https://github.com/Hubujiu/Invaria.git`。进入仓库根目录，以 `npm pkg get version` 确认 `"0.6.0"`，再执行以下命令。独立安装见 [CLI 包](docs/gate/cli.md)。如需业务仓 CI 模板、MCP 服务或本地验收脚本，请使用源码仓或完整离线包。

```sh
npm ci --ignore-scripts --no-audit
npm run demo
node compiler/cli.mjs verify output/gate
node compiler/cli.mjs route stock reserve --model output/gate/model.json --root examples/market
```

打开 `output/gate/index.html`。检查、PR 与导出命令返回的退出码依次表示通过 0、阻断 1、工具错误 2、须独立审批 3。报告包含源码，分享前请核实访问权限。

## 跑真实的跨语言路径

先在源码仓执行上面的 `npm ci`。在 Linux x86-64 上准备 CPython 3.12、pip 和 dpkg-deb。`demo:cgo` 需要 Go SDK（[本次实测为 Go 1.26.12](docs/gate/interop.md#运行与复验)），`demo:dispatch` 需要 JDK 21，`demo:jdbc` 两者都需要。完整验收另需 Chromium 和 Linux 网络命名空间。首次安装需联网或使用[离线包](docs/gate/offline.md)。

```sh
python3 -I compiler/setup.py
node compiler/cli.mjs doctor --root examples/polyglot/hybrid
npm run demo:hybrid
node compiler/cli.mjs route stock Reserve --caller src/orders/terminal.cs --model output/hybrid/model.json
npm run demo:cgo
npm run demo:sqlite
npm run demo:native
npm run demo:dispatch
npm run demo:orm
npm run demo:jdbc
```

C# 与 Python 两个客户端会落到同一个 Rust 入口，经 C++ 验证后在 C 数组上扣减。其他样例包含 Go 调用原生库、Django 条件更新，以及 Node.js 与 Python 共享 SQLite 表。还有四组[多套构建与宏、反射候选、跨框架写入的案例](docs/gate/boundaries.md)。[四语言账本](examples/boundaries/jdbc)由 Python 定义表，Java 预留，Go 和 TypeScript 查询。以下重放共享 SQLite 项目的一次绕写。

```sh
git clone -q -b main docs/gate/evidence/sqlite.bundle output/sqlite-history
# 预期退出 1，打开 output/sqlite-review/index.html 检查订单源码第 10 行
node compiler/cli.mjs pr --root output/sqlite-history --base good --head bad --out output/sqlite-review
# 预期退出 0
node compiler/cli.mjs pr --root output/sqlite-history --base bad --head fixed --out output/sqlite-fix
```

## 覆盖与复验

从源码执行完整验收时，先按上文安装根目录依赖与分析器，再单独安装 MCP 客户端的依赖。仅运行 TypeScript 快速示例无需此步骤。执行真实 ORM 重放和离线打包前还需[准备运行资产](docs/gate/release.md#准备依赖)。

```sh
npm ci --prefix integrations/mcp --ignore-scripts --no-audit
npm run verify:all
```

16 种编程语言为 TypeScript、JavaScript、Python、Java、Go、Rust、C、C++、C#、Kotlin、Scala、Swift、PHP、Ruby、Lua 和 Dart。另支持限定的 SQLite 语法。不同语言的语义解析深度不同。一旦识别出受保护的操作却不能确认调用目标，门禁会阻断并要求复核。未建模的动态行为仍可能漏检，静态证据无法替代数据库权限和业务正确性测试。

- `npm run verify:all` 从空索引执行合规、绕写、修复、未知、私有入口与规则审批场景并验证浏览器渲染。
- `npm run test:reports` 检查地图、摘要和诊断是否与当前工具和模型一致。`npm run test:capacity` 实测 10,000 个文件的上限及超限退出。
- `npm run test:bundles` 使用[留存的 Git 历史](docs/gate/evidence/run.json)独立复算。`npm run test:workflow` 演练工具仓合并。`npm run test:consumer` 演练[独立业务仓门禁](docs/gate/consumer.md)，覆盖 6 个双亲合并场景。
- `npm run verify:boundaries` 专门检查动态绑定与数据库边界。`npm run test:runtime:boundaries` 编译并运行可信样例。`npm run test:runtime:clients` 复核 16 种语言交给外部客户端的参数。源码检出后先执行 `npm ci --prefix compiler/test/drizzle --ignore-scripts --no-audit`。`npm run test:orm` 与 `npm run test:rusqlite` 复验真实数据库。后者包含 `test:jdbc`，还会用 Rust 驱动和 Node 独立复核[执行轨迹与库存变化](docs/gate/evidence/rusqlite-runtime.json)。
- `npm run test:focused` 重放三笔独立 PR，检查 [C++ 虚调用与嵌套宏](docs/gate/evidence/cpp-review.png)、[注入式 Knex 查询](docs/gate/evidence/knex-review.png)和[反射选择读写](docs/gate/evidence/reflect-review.png)。在 `output/focused/{cpp,knex,reflect}/pr` 打开对应的 `index.html`。执行完 `test:orm` 与 `test:rusqlite` 后，可以用 `npm run test:db:reports -- --live` 核实运行记录。
- `npm run test:runtime` 编译执行可信正反例。`npm run test:sqlite`、`npm run test:django` 和 `npm run test:mcp` 分别验证数据库行为和只读协议。依赖见[部署说明](docs/gate/production.md)。[独立的 SQLite 写锁实验](scripts/releases/0.6.0/sqlite/README.md)对照同进程混用两套实现和分进程预留库存的结果。
- [导航示例](docs/gate/reader.md)列出精简包的使用方法。用 `find` 找入口，`route` 指向写入行，`refs` 查看每一次调用或读写，`changes` 查看受影响的测试，`contracts` 核实各构建回执。大量开放回调可用 `findings --group-callbacks` 汇总，再用 `findings --related ID` 逐条展开。只需写入路径时用 MCP 的 [`--compact` 模式](docs/gate/production.md#仅需写入路径的-agent)，[实测](docs/gate/verification.md#mcp-调用成本)包含第一次查询的工具成本。正式启用 CI 前请先固定工作流、强制独立审批并检查真实项目覆盖范围。

在源码仓运行 `npm test` 会连同旧工作台一起测试，需要额外的 Python 依赖和本地回环接口。[历史样本与复测条件](docs/gate/verification.md#在新克隆和带历史样本的目录中重跑)列出了新克隆能运行的 540 项和需外部副本的 12 项。现行编译器的 `npm run verify:all` 不需要恢复旧工作台。

下方保留历史原型与研究资料。运行新编译器无需启动旧工作台。

---

## 历史原型 · 从仓库全景读到源码

用仓库和版本生成全景，选择功能查看动作、条件和源码，再从实体反查使用它的功能。可以在同一张图打开固定版本的 PR。

## 本地开始

需要 Git、Python 3.12 和 Node.js 24。工作台自动识别以下虚拟环境。

```sh
python3.12 -m venv output/universal/venv
output/universal/venv/bin/python -m pip install -r panorama/requirements.txt
npm start
```

也可直接用命令行生成独立 HTML，打开 `output/panorama/index.html`。

```sh
output/universal/venv/bin/python panorama/cli.py Hubujiu/SCAU-Link 32a153e0bf6a9fd70e7a3acee5d1962c924c5514
```

[完整操作、证据协议和 PR 命令](docs/panorama.md) · [本轮验收与限制](docs/panorama-validation.md)

默认本地分析使用源码分组。设置 `INVARIA_AGENT` 后可分批生成业务标注。无论是否启用 Agent，程序都从固定对象建立事实图，缺少依据的绑定保留未知。生成的 HTML 包含选取的源码，请按仓库权限保管。

## 历史阅读器与示例

以下内容用于复验历史图纸和评审材料。原有 `index.html` 仍可从本地服务的 `/index.html` 访问。

[从 SCAU-Link 的套餐到期日开始](index.html#atlas/scau)。沿图读条件和结果，点“关键代码”查看直接依据，再按需展开项目里的函数、类型和配置。从片段可以反查业务节点，返回时保留已经走过的路径。

想先比较 8 个仓库的 10 张图，打开 **`Invaria-Review.html`**，从评分进入实际图和源码。单文件 `Invaria-Reader.html` 默认进入 SCAU-Link 的套餐问题。完整项目保留原来的 Saleor 首页，在顶部仓库菜单中选择“仓库阅读”可切换过来。

| 想做什么 | 入口 | 需要准备什么 |
| --- | --- | --- |
| 离线读图 | 单文件 `Invaria-Reader.html` 或 [阅读器指南](docs/atlas/reader.md) | 现代浏览器。图、摘录和许可已内嵌，只有打开上游原文需要联网。 |
| 解释自己的项目 | [invaria-flow](skills/invaria-flow/SKILL.md) · [两文件示例](skills/invaria-flow/references/indexing.md#独立示例) | 解压 `invaria-flow.zip`，将整个 `invaria-flow/` 目录放进 `$CODEX_HOME/skills/`，默认是 `~/.codex/skills/`。辅助脚本只用 Python 3.12 标准库。 |
| 从图构建 HTML | [工具包](docs/atlas/toolkit.md) · [自定义图](docs/atlas/reader.md#把自己的图导出成单文件) | `Invaria-Toolkit.zip` 或本项目源码，Node.js 24.2+。不需要启动目标项目或连接数据库。 |
| 判断上下文是否够用 | [评测和取舍](docs/atlas/evaluation.md) · [逐题量测](docs/atlas/measurements.md) | 按问题核对决定结果的代码和删去它可能造成的误读。行数只衡量已选片段，不能替代真人阅读测试。 |
| 查看一个并发反例 | [状态图](index.html#formal/risk/ABAB/4) · [模型和源码映射](formal/README.md) | 浏览内置状态图无需 Java。只有独立复算模型需要 Java 和 TLA+ Tools。 |

### 用一个问题选图

- **普通应用**。SCAU-Link 的[日志分母](index.html#atlas/scau-logs/limited/countText~matching)按筛选命中数计算。[并排查看 Rust 和 C++](index.html#atlas/scau-logs/limited/countText~matching/_/full) 后，还可沿[跨语言回执](index.html#atlas/scau-logs/limited/countText~receiveCount~rustCount~sendCount)核对数据传递。另见[定时重连](index.html#atlas/scau-reconnect/slot)和 [Cover Atelier 的导出取消](index.html#atlas/cover/encode)。
- **模型与工具**。比较 [Pi 的工具拦截](index.html#atlas/pi/batch)、[Harness 的对话压缩](index.html#atlas/harness/empty)和 [DeepSeek-V3 的批量停止条件](index.html#atlas/deepseek/finished/_/_/reading)。
- **命令行与大仓库**。对照 [Google Java Format 的检查模式](index.html#atlas/java/policy)、[Redis 的类型处理](index.html#atlas/redis/type)和 [MySQL 的分页](index.html#atlas/mysql/skip)。

每张图只解释固定版本的一个问题。虚拟实体把散落的参数与值合在一起读，页面会注明它在源码中的实际形态。

### 技能如何取回上下文

本次[交付的技能](docs/invaria-flow-release.sha256)在 Cover Atelier 第四次试读和 Cobra 试读之后，给[上下文指南](skills/invaria-flow/references/context.md)补了一段说明，区分片段能直接证明的行为和仍要核对的依赖。其余 16 个文件与[第四次试读版本](docs/atlas/trial/current.sha256)相同。试读结果只对应当时的版本。

先试[自带的两文件示例](skills/invaria-flow/references/indexing.md#独立示例)。以下命令从解压后的 `invaria-flow/` 运行。在完整源码中则先进入 `skills/invaria-flow/`。

```sh
python -B -X utf8 scripts/scan.py references/example --out review-index --jobs 1
python -B -X utf8 scripts/context.py references/example/display.flow.json --repo references/example --index review-index --reading --lines 15
```

这张图自带 [`reading` 清单](skills/invaria-flow/references/graph.md)。一份清单围绕一个主要问题取材。`--reading` 按清单依次取回返回分支、项目内清理规则和导入位置，共 15 行。行数预算改成 10 时，第一段完整展开，余下两段列在 `pending`。

内置 10 张图的评审问题由 [questions.json](docs/atlas/questions.json) 单独维护，由阅读器在构建时载入。命令行的 `--reading` 只读取图自身的 `reading` 字段。要在完整工程里按节点核对内置问题，回到项目根目录运行以下命令。

```sh
python -B -X utf8 skills/invaria-flow/scripts/context.py examples/atlas/scau-logs.flow.json --snapshot vendor/atlas/scau-logs.json --node limited
```

### 重建阅读器

从本项目或解压后的 `Invaria-Toolkit/` 目录运行。内置图使用已核对的摘录，无需克隆示例仓库。评测和评审构建脚本使用 `import.meta.main`，以下命令以 Node.js 24.22.3 为准。

```sh
node scripts/atlas.mjs --check
node scripts/atlas-evaluation.mjs --check
node scripts/build-atlas.mjs output/Invaria-Reader.html
node scripts/atlas-review.mjs --reader output/Invaria-Reader.html --out output/Invaria-Review.html
node scripts/build-atlas.mjs output/graphs.html --no-formal
```

如果结论取决于另一个仓库的实现，先分别标注两处源码，再按[跨仓库对照说明](docs/atlas/links.md)用 `build-atlas.mjs --links` 建立双向跳转。注明版本依据和仍待核对的边界。该选项用于导出自己的图，不影响内置十题的统计。

普通流程由技能做静态解读。并发示例单独用 TLC 枚举有限模型，再把转换对照到限定语法下的源码。两个请求分别读取同一份额度时，即使每次写入都是原子的，先判断再扣减仍可能出错。图中可对照[分步原子减](index.html#formal/split/ABAB/4)和[比较并交换](index.html#formal/cas/ABAB/4)。结论依赖模型假设，不能外推至未建模的并发场景。

## 完整项目中的旧版示例与变更审查

换机或继续开发先读 [HANDOFF.md](HANDOFF.md)。以下 Saleor、Orbit Shop、数据库实验与本地服务只用于完整项目。完整源码包已含固定版本的两个示例仓库。仅从 GitHub 克隆时，在根目录运行 `node scripts/restore-demo.mjs --saleor` 恢复它们。

**先看 [多仓库图纸](atlas.html)**。左边是功能，右边是实现模块。点「购票」可查看每条分支，点 [PR 变更](atlas.html#pr) 查看 `WAITING` 为什么在一个没有修改的函数里落空。切到 [修复版](atlas.html?project=fix#pr) 对照。也可以直接看[借书的八个场景](atlas.html?project=library#flow?f=desk.py%3A%3Aborrow)，或打开[口袋图书馆的业务全景](examples/pocket-library/index.html)。

若多个业务共用同一地址，试试[烘焙店的两个批次查询](atlas.html?project=graphql#operations?s=lotCount)。同名操作分别返回 12 和 −1。图纸按接口定义区分它们，并单列字段声明和处理代码。[GraphQL 指南](skills/invaria-flow/references/graphql.md) 也适用于只提供接口契约的仓库。

**分析自己的仓库** 需要 Python 3.12。默认读取本地源码，分析目标项目时不执行其中的代码。下面两条命令生成并重新核验同一份图纸。

```sh
python -B -X utf8 skills/invaria-flow/scripts/analyze.py /path/to/repo --out output/map
python -B -X utf8 skills/invaria-flow/scripts/analyze.py /path/to/repo --verify output/map
```

打开 `output/map/index.html`。[分析指南](model/atlas.md) 说明如何限定范围、加入分层规则、比较两个版本和检查有限模型。[Skill](skills/invaria-flow/SKILL.md) 和 [分支评测](model/atlas-benchmark.md) 可独立阅读。示例合集有十二个视图，包含七种语言的对照代码。也可以从[旧设备回收站](atlas.html?project=service#map)看三个服务如何声明接口，追到遗漏的隔离分支。

**分析 Java、Rust、C# 或使用通用模式**，先按[安装说明](skills/invaria-flow/references/universal.md)准备固定的 Tree-sitter 语法包。看[库存预留](atlas.html?project=stock#flow?f=Stock.java%3A%3AStock.reserve)时，点开同步边界就能核对监视器保护的实例和源码范围。[迁移复测](model/atlas-tree-sitter.md)记录了与 JDK 的对照、漏报和耗时。

**原有 [Saleor 和 orbit-shop 工作台](index.html)** 可从 Saleor 的用途和核心能力开始浏览。网店和商家后台共用这套电商后端。可以从发布商品、加入购物车、提交订单、发货履约开始，按需展开关联操作、业务步骤、模块、文件和源码。首页的业务视图与模块视图共用一张图。

Windows 上双击 [start.cmd](start.cmd) 可启用本地 Git 读取、SQLite 复验和合并预检。需要 Node.js 24 或以上版本和 Git，无需安装 npm 依赖。也可以在项目根目录运行 `node server.mjs`。默认打开 [127.0.0.1:4173](http://127.0.0.1:4173/)，端口被占用时以终端输出为准。

如已安装 Local API Workbench，可以用 [start-workbench.cmd](start-workbench.cmd) 直接调用它的 SQLite 只读查询器。默认与 Invaria 同级放置，读取 Invaria 附带的空库。设置 `INVARIA_WORKBENCH_ROOT` 和 `INVARIA_DB` 可以指定其他路径。见[数据库接入](model/workbench.md)。

## 实体与并发

在完整项目的顶部仓库菜单选择“交互示例”，或从 Saleor 侧栏进入“实体与并发”。历史实验仅供对照，顶部可转到独立的 [TLA+ 并发状态图](index.html#formal/risk/ABAB/4)。示例默认进入 [C · 时序](index.html#saleor/lens/stock/c)。先看 T2 的第二次读取，再走到 [T4 的两张成功凭证](index.html#saleor/lens/stock/c/risk~ABAB~3)。可以切到 [A · 流程](index.html#saleor/lens/stock/a/risk~ABAB~3) 核对分支，或切到 [B · 实体](index.html#saleor/lens/stock/b/risk~ABAB~3) 查看字段和表。切换视图保留当前策略、顺序和步骤。详见[三版走查与评审](docs/lens-evaluation.md)。

点字段、动作、实现或库表可逐层查证。放大后可以继续跳转，左箭头、`Esc` 和浏览器后退逐层返回，右上角 × 关闭整组详情。复制位置链接可保留当前步骤、选中字段或行号，直接打开链接时没有之前的阅读历史。

| 问题 | 入口与证据 |
| --- | --- |
| 最后一件库存为什么能卖两次 | Orbit Shop 的两个 SQLite 连接各请求 1 件。每个请求各有一次读和一次提交，六种合法交错中，[旧值写回](index.html#saleor/lens/stock/c/risk~ABAB~3) 有四种超卖。余额为 0 也可能已经批准 2 件。对照[条件扣减](index.html#saleor/lens/stock/c/fixed~ABAB~3!entity~stock~take)、[事务内重读](index.html#saleor/lens/stock/c/base~ABAB~3)和 [TLC 反例](index.html#saleor/lens/stock/c/risk~ABAB~3!proof~Stale)。 |
| 原子计数器为什么还会出现负数 | [分开判断和原子减](index.html#saleor/lens/stock/c/split~ABAB~3) 与 [CAS 失败后重新检查](index.html#saleor/lens/stock/c/cas~ABAB~3!entity~atomicStock~reserved) 使用同一教学类。六种调度仅穷举这里定义的两个请求和两个检查点。 |
| A 已付款，B 没有到账 | 查看中间层如何区分[拒收](index.html#saleor/lens/payment/c/failed)、[退款补偿](index.html#saleor/lens/payment/c/compensate)与[回执未知](index.html#saleor/lens/payment/c/unknown)。回执未知时保留待核对状态。该示例不执行实际转账。 |
| 一组形参能否当成一个实体阅读 | [账户更新资料](index.html#saleor/lens/account/c/update!entity~credentials~password) 将 `name` 和 `password` 组合为虚拟实体。再看 [Saleor 分配参数](index.html#saleor/chain/checkout/allocate!virtual~allocate~channel) 的函数签名、已收录调用点和传入表达式。虚拟实体没有对应的 DTO 类或表。 |
| Saleor 下单在哪里处理冲突 | 以 [预检后注入并发变更](index.html#saleor/chain/checkout/allocate/race~race~1) 为起点，切到[持锁冲突](index.html#saleor/chain/checkout/allocate/race~stock~2)、[支付后缺货](index.html#saleor/chain/checkout/allocate/race~payment-race~2)和[回滚](index.html#saleor/chain/checkout/allocate/race~rollback~2)。保存的 PostgreSQL 实验可以追到行锁和 [Stock.quantity_allocated](index.html#saleor/chain/checkout/allocate!orm~Stock~fields~quantity_allocated)。这里分配库存，履约扣减另有实现。 |

旧版演示文件与完整项目首页共用源码和数据。解压 `Invaria-Next-source.zip` 后进入 `Invaria/`，执行以下命令即可重建。只克隆主仓库时请先按上文恢复两个示例仓库。

```sh
node scripts/build.mjs
node scripts/build.mjs --stock ../Invaria.html
npm test
```

`index.html` 默认进入项目全景，`../Invaria.html` 默认进入库存时序。已有位置链接优先。两个文件都能离线浏览示例、内嵌代码与已有实验记录。读取其余本地源码或重跑实验需要启动服务，重跑 TLC 还需要 Java 和已校验的工具包。

## 从问题进入仓库

| 想了解什么 | 入口 | 能看到什么 |
| --- | --- | --- |
| 仓库做什么 | [项目全景](index.html#saleor/overview) → [功能链路](index.html#saleor/chains) | 12 条标注链路，覆盖顾客、商家和系统任务。 |
| 发布商品要传什么 | [填写商品资料](index.html#saleor/chain/publish/productInput/api) | GraphQL 请求、参数、必填条件和写入的实体。上架渠道使用另一条请求。 |
| 名称校验由谁执行 | [商品名称](index.html#saleor/chain/publish/productInput/data~Product~fields~name) → [上限改为 120](index.html#saleor/example/product-name) | 从字段定位声明、验证代码和数据库列。对照示例补丁、12 组接口输入与实际写入。 |
| 一个字段来自哪个父类 | [商品继承树](index.html#saleor/entities/Product~tree~SeoModel) → [外键关系](index.html#saleor/entities/Product~refs) | 区分继承、引用与被引用，逐层展开相邻类和表，再回到业务步骤。 |
| 模型与表会不会不一致 | [促销规则](index.html#saleor/entities/PromotionRule~db~variants_dirty) | 对照迁移后的 PostgreSQL 列、模型声明和历史迁移。也能导入实际部署的单表结构。 |
| 下单何时释放锁 | [事务边界](index.html#saleor/chain/checkout/allocate/tx) → [两个会话的实测](index.html#saleor/chain/checkout/allocate/tx~transaction~create~evidence) | 分开发生的原子写入分别画框。切换支付路径、点锁或查看保存点回滚后的实测结果。 |
| 这一步怎么测 | [填写商品资料的测试](index.html#saleor/chain/publish/productInput/tests) → [历次运行](index.html#saleor/standards/runs) · [静态规则](index.html#saleor/standards/rules) | 按步骤、整条链路和检查配置分别看断言、运行结果与缺口。 |
| 谁决定结算与库存 | [提交订单](index.html#saleor/chain/checkout/paymentChoice) → 选择支付路径 | 两个出口分别展开到计价和库存分配。可再进入支付分支的源码导览。 |
| 增加了哪一步 | [并发加购](index.html#saleor/review/cart) | 对照插入的锁内重新匹配步骤，以及旧商品行匹配中传递的强制新建标记。 |
| 无代码变化的新风险 | [重复商品行反例](index.html#saleor/review/race) | 逐步回放同一版本下的交错，查看模型输入和日志，再跳到修复提交。 |
| 内部行为如何波及多个入口 | [多仓库存](index.html#saleor/review/stock) | 在检查草稿和转单之间切换，逐层展开输入输出、SQL、[49 组实测](index.html#saleor/change)和 Git 差异。 |
| 缩短链路、增加可选分支 | [移除多余查询](index.html#saleor/review/promotion) · [员工通知](index.html#saleor/review/notify) | 原路径和新路径并排，区分删除和提交后的条件回调。 |
| 修复后如何预防同类问题 | [渠道筛选](index.html#saleor/review/filter) → [静态规则](index.html#saleor/review/lint) | 将原始故障、隔离执行和随后增加的 Semgrep 规则关联。 |
| 怎样审查本地改动 | [变更审查](index.html#saleor/reviews) → 定位新变更 | 从真实补丁或工作区自动找位置，补充业务变化后生成对照图和交接单。 |
| 怎样复用回归条件 | [回归条件](index.html#rules/risk/regressions) → 加入 4 条典型条件 | 选择不同候选重跑，核对预期、上次和本次的实际结果。 |
| 如何改进长期约束 | 左上角切到 [orbit-shop](index.html#overview/risk) | 修改示例、验证候选、检查覆盖盲区和合并条件。 |

红色 − 表示修改前，绿色 + 表示修改后，黄色标出共同节点的内部变化。版本颜色与验证结果分开。`Ctrl K` 搜索链路、步骤、文件和提交，`Esc` 关闭浮层，方向键可以单步回放。可将常用链路固定到侧栏，或导出说明交接。

## 定位自己的改动

在 [变更审查](index.html#saleor/reviews) 选择“定位新变更”。可以粘贴 Git diff、打开文本补丁、读取一份收录提交的原始补丁，或在本地服务中读取 Saleor 当前工作区。工作区比较基准是 `b53cd68`。未跟踪文件只列出路径。输入只在当前标签页内分析，不应用补丁或执行其中的代码。

可以先用随附的三个例子走一遍。

1. 打开 [stock.diff](examples/stock.diff)，点击“载入说明”，选择 [stock.review.json](examples/stock.review.json)。打开“链路对照”，在“检查订单草稿”和“草稿转订单”之间切换。两个入口都在第 3 步使用同一库存判断。右侧对照前后输出和代码。点击“导出交接单”可得到[这份 Markdown](examples/stock.md)。
2. 打开 [channel-description.diff](examples/channel-description.diff)。它来自 Saleor 提交 `5af2709` 对单个渠道文件的修改。两层静态导入可以追到发布商品，但差异只清理了旧版本说明。选择“归为辅助改动”，或者载入 [channel-description.review.json](examples/channel-description.review.json)。这两个片段会进入审查汇总。

3. [调整商品名称长度](index.html#saleor/example/product-name) 是独立的[示例补丁](examples/product-name.diff)。一个字段变动关联到填写和保存两步。界面可查看这份补丁的边界实验，[示例交接单](examples/product-name.md) 同时列出实测结果、关联定义和复核建议。补丁内容或基准改变就不再附带该实验。

定位分为语句、同函数、关联定义和未定位四类。实体字段、约束、迁移、接口、锁和事务可以关联到各自步骤。测试和静态规则的调整单列，不能直接推断线上行为变了。未定位的实现文件还会列出同文件或两层以内的静态导入线索，跳过测试与已知仅用于类型检查的导入。这些关联无法证明运行时经过了哪个分支。为片段补充说明，可以指定新增、移除、替换、换序、分支、内部行为或约束变化。共享步骤可以选择同步到多条链路。文档、测试、工具等辅助改动单列，需写明依据。

业务说明、文件关联与运行证据分别保存。导出记录后，下一位维护者读取相同补丁即可载入说明。补丁内容或快照变化时拒绝套用旧说明。“记住文件关联”只在本地保存路径与步骤标识。通过“文件关联”可查看、删除或单独导出。再次修改同一文件会收到排查提示，不能据此断言行为和检查结果。

命令行和 HTML 共用定位、比较与交接规则。在项目根目录执行下列命令。

```sh
node scripts/impact.mjs
node scripts/impact.mjs examples/stock.diff --review examples/stock.review.json --markdown
node scripts/impact.mjs examples/stock.diff --review examples/stock.review.json --require-reviewed
node scripts/impact.mjs examples/product-name.diff --markdown
node scripts/impact.mjs path/to/change.diff --links path/to/links.json
```

缺省比较 Saleor 工作区。`--require-reviewed` 在仍有未说明片段时返回 1，输入错误、记录冲突或快照不符时返回 2，所有片段有说明时返回 0。该选项检查说明是否齐全，不能验证内容是否正确，也不授予合并许可。`--markdown` 生成供阅读的交接单，默认输出 JSON。

[规则与扩展说明](model/README.md) 介绍如何登记功能、对齐结构、处理分支变化和保留未知项。[链路目录](model/saleor.mjs) 单独维护业务词汇、源码引用和审查说明。[比较器](lib/chains.mjs) 依据稳定标识计算变化。自动定位使用静态位置，完整的业务解释仍需人工标注。

## 两个真实仓库

### [orbit-shop](orbit-shop/) · 可执行交易样例

这是为演示编写的独立 Git 仓库，有 8 个本地分支、9 个提交，包含订单、库存、支付准入、SQLite、规约和可执行检查。没有真实支付。随附 [Git bundle](vendor/orbit-shop.bundle) 保存固定历史，网页切换候选只在隔离副本中读取和运行，不会改变你编辑中的分支。

| 分支 | 预期观察 |
| --- | --- |
| `main` | 可信对照基线。事务中重读库存 |
| `refactor/reserve-stock` | 复用旧余额，INV-01 拒绝超卖 |
| `fix/atomic-reserve` | 单条 SQL 按余量扣减，全部通过 |
| `regression/payment` | 缺货仍开放支付，ORD-01 拒绝 |
| `review/criteria` | 检查被削弱，6 条都绿，独立预检仍要求单独审查 |
| `lab/partial-release` | 故意把归还件数写死为 1，旧检查漏检 |
| `lab/quantity-check` | 单独的实验基线，扩展取消用例，业务代码与修复版相同 |
| `lab/retest-partial-release` | 相同缺陷遇到扩展用例，ORD-02 失败 |

[并发下单](index.html#review/risk/flow/race) 的 6 种交错有 4 种超卖。打开黄色步骤对照实际结果，再查看修复方案。采纳方案或勾选任务不会改变验证结论。切换候选之后重新验证，最后用独立的合并预检核对。另见[取消多件商品的覆盖盲区](index.html#lab)。

编辑 [库存实现](orbit-shop/src/inventory/reserve.mjs) 或 [支付判断](orbit-shop/src/payments/authorize.mjs)。从顶部分支菜单选择“读取本地工作区”，再点“运行验证”。窗口处于前台时大约每 7 秒复查一次，在对话框外工作。未提交的变化也会让证据失效。建议只运行自己信任的本地示例代码。服务仅监听回环地址，验证会以当前用户身份在本机执行代码，没有沙箱。

从项目根目录可以直接运行这些命令。前两条检查当前工作区，下面的合并预检要求 `orbit-shop` 处于干净的 main 分支。故意带有回归的候选会返回非零退出码。

```sh
node orbit-shop/example.mjs
node orbit-shop/checks/gate.mjs --base main
node orbit-shop/checks/merge.mjs refactor/reserve-stock
node orbit-shop/checks/merge.mjs fix/atomic-reserve
node orbit-shop/checks/merge.mjs review/criteria
node scripts/coverage.mjs
```

- 规则见 [spec/rules.json](orbit-shop/spec/rules.json)，行为检查见 [checks/scenarios.mjs](orbit-shop/checks/scenarios.mjs)。内容指纹涵盖 src、checks、spec、.github 和 package.json，统一文本换行后计算 SHA-256。未映射的新源码会阻塞。静态边界检查仅识别预先定义的模式。
- [合并脚本](orbit-shop/checks/merge.mjs) 从当前可信基线执行，检查标准改动、候选提交和实际结果。默认只做预检，界面从不请求实际合并。只有命令行明确加入 `--apply` 才会尝试快进。附带的自动化测试只对一次性副本使用它。
- 当前没有远端分支保护。手动执行 Git 合并仍可绕过本地命令。生产环境需要独立可信的 CI、受保护的合并入口、规则审查权限和不可篡改的运行记录。
- “执行任务”只显示工作进度。人工复核与方案采纳仅存本机。证据需要绑定代码和规则，不能靠人工操作标绿。
- 两条 SQLite 连接共享一个临时数据库。每个客户端按先读后提交的顺序放行，枚举 6 种可复现的交错。这些检查尚未覆盖真实分布式时序、故障恢复和任意数量的请求。

#### 将发现的问题保存为回归条件

在[覆盖盲区](index.html#lab)选择 2 件并点“保存为回归条件”。本地服务会用同一组输入复现历史漏退版本。库存 3 件，购买 2 件，第一次取消后应回到 3 件，故障版只回到 2 件。重复取消也没有补齐。每次执行场景都会重新创建独立的 SQLite 内存数据库。

在[回归条件](index.html#rules/risk/regressions)点击“加入 4 条典型条件”和“运行验证”。并发场景以两个订单的读取、提交顺序 A 读、B 读、A 写、B 写为准。风险版会在 3 件库存上批准两笔各 2 件的订单。切换到“原子扣减”后上次结果过期，重新验证即可对照。也可以自己录入初始库存、数量和场景，或导入 [quality-policy.json](examples/quality-policy.json)。

条件默认保存在当前浏览器，可导出到团队管理的文件。导入时合并去重，只恢复数字和场景标识，丢弃报告中的结论。检查绑定候选提交、源码指纹、检查器版本和输入列表。离线文件运行内存适配器。本地页面验证和独立预检会重跑保存的条件。仓库原有的六条规则不被修改。

```sh
node scripts/regression.mjs fixed examples/quality-policy.json
node scripts/regression.mjs risk examples/quality-policy.json
node scripts/regression.mjs partial examples/quality-policy.json
node scripts/regression.mjs work examples/quality-policy.json
```

`fixed` 通过，`risk` 和 `partial` 复现回归并返回 1。`work` 检查当前 orbit-shop 工作区。也可以使用 `base`、`payment` 和 `criteria`。命令本身只核对指定的回归条件。通过返回 0，未通过返回 1，执行不完整返回 2。在团队流程中需要分别执行仓库检查与已审查的回归文件，不能只依赖某个浏览器中保存的状态。

### [Saleor](output/sources/saleor/) · 开源项目的固定浅克隆

恢复示例仓库后可查阅 [b53cd68](https://github.com/saleor/saleor/tree/b53cd6818e1bfa31037f27285a248bd89aa1dd06) 的实际工作树和 81 个提交的历史。4,743 个跟踪文件中解析了 4,397 个 Python 文件，提取了 17,178 对内部文件导入。导览由人工选取业务路径，任意 Python 文件的入口和测试候选由语法树索引查找。两者分别标明依据。

- 文件详情中的“找入口与测试”默认反向查找两层，可扩到四层。每个起点只展示一条最短路径。测试代码不会作为中间跳板。跳过显式正向 TYPE_CHECKING 守卫，其他条件导入仍可能存在。接口候选来自 GraphQL 中定义变更方法的文件。静态导入无法证明运行时调用、测试覆盖或没有其他风险。
- [交接单样例](examples/checkout-stock.md) 包含固定提交的行链接、导入语句和需要核对的事项。复制的页面链接用于同一台电脑上的服务，给其他人分享时建议提供 Markdown 或完整项目包。
- [Saleor #19876 的真实提交](https://github.com/saleor/saleor/commit/62c1fd378587345ab245bc242baf52456cde7f51) 修复不同仓库同量库存被去重的问题。[复现脚本](scripts/saleor-case.py) 核对原始 Git 对象，提取原聚合、校验函数及测试体，在最小 Django ORM 与 SQLite 数据库里执行。两个合格仓库各有 2 件，申请 3 件时，修复前读出 2，修复后读出 4。额外 49 组双仓输入，从 6 组少算降到 0 组。
- 上述 SQLite 复盘只覆盖双仓、无分配、无预留的条件。额外 49 组输入和上游 2 个参数化用例分开记录。
- [实体、事务和测试的证据](model/evidence.md) 来自另一组实验。已在隔离的 PostgreSQL 上执行完整迁移，核对 137 个实体对应的表，运行 76 个参数化后的指定用例，分别观察下单锁与商品名称边界。只运行了选定的 Saleor 测试。[静态规则](index.html#saleor/standards/rules) 另收录 Ruff 0.12.11 对 4,388 个文件的只读检查，支持按编号、名称和类别查规则。其他工具显示配置及触发范围。可从任一节点追溯来源和未验证的部分。

## 长期效果的判断依据

这份原型提供可复现的具体缺陷和约束，尚无团队长期使用数据。接入日常流程后，可以按版本跟踪未定位的改动、失效证据、规则例外、合并后回归与同类问题复发，以及维护者从收到改动到定位受影响步骤所需的时间。应同时核对判断是否正确、是否漏掉分支。单次操作更快并不能证明长期质量提升。

## 改界面、重建与测试

### 多仓库图纸与 Skill

图纸由 [分析器](skills/invaria-flow/scripts/analyze.py) 和 [页面模板](skills/invaria-flow/templates/atlas.html) 生成。运行 `npm run atlas:check` 可快速检查已发布图纸与输入有没有变化。`npm run atlas` 会在 `output/atlas-core.html` 重建六个基础视图。完整重建、[架构审查原则](skills/invaria-flow/references/architecture.md)、[真实接口核对](model/interface-benchmark.md) 和 [Saleor PR 复现](model/atlas.md) 分开保存。

用 `python -B -X utf8 scripts/package-atlas.py` 生成独立 Skill 包与离线合集，加 `--verify` 复核两份压缩包。写出离线合集和完整包之前会自动校验图纸与登记输入的字节。已具备本地 Playwright 和 Chromium 时，可用 `npm run test:browser` 验收多仓库图纸、图书馆和原有工作台。

### 原有工作台

- [ui/](ui/) 是原生 HTML、CSS 和 JavaScript 源码。[panorama.js](ui/panorama.js) 管全景和链路目录，[compare.js](ui/compare.js) 管图形对照与代码段，[trace.js](ui/trace.js) 管模型回放和证据，[importer.js](ui/importer.js) 管新补丁。[shell.js](ui/shell.js) 管布局，[graph.js](ui/graph.js) 管业务图和回放，[events.js](ui/events.js) 管交互，[coverage.js](ui/coverage.js) 管规则实验，[routes.js](ui/routes.js) 管路径和交接单。
- [domain.js](ui/domain.js) 组织节点详情、事务边界和锁，[entities.js](ui/entities.js) 展开属性和父子类，[database.js](ui/database.js) 核对表结构，[quality.js](ui/quality.js) 关联测试和静态规则，[linked-impact.js](ui/linked-impact.js) 连接改动与定义。[扩展指南](model/evidence.md) 说明如何更新标注、重建索引和复跑实验。
- [lib/](lib/) 管 Git 快照、证据指纹与对照实验。[server.mjs](server.mjs) 提供本地接口。预置证据和静态资源在 [vendor/](vendor/)。编辑源文件后运行以下命令，不建议直接改生成的 HTML。

```sh
node scripts/build.mjs
npm test
```

**完整版 index.html** 内嵌字体、图标、候选源码、SQLite 报告、TLC 输出、Saleor 路径、129 个重点文件全文、Django 实体、迁移后的表结构与实验记录。离线重跑使用相同业务函数与检查场景，以及浏览器内存库存。独立 Git 预检、读取工作区、未内嵌的 Saleor 源码和重跑对照实验依赖本地服务。界面使用现代 Chrome 或 Edge 的 DecompressionStream。

**可选的证据重建**。常规修改界面无需下列步骤。重新生成模型证据需 Java 17 与固定的 [TLA+ Tools v1.7.4](https://github.com/tlaplus/tlaplus/releases/tag/v1.7.4)。项目包提供已记录的结果，JAR 由可选脚本下载并核对 SHA-256，也可设置 `TLA2TOOLS` 指向已下载的同版文件。orbit-shop 模型只描述两个各请求 1 件的客户端、初始库存 1 件与原子提交边界。Saleor 加购模型只描述两个请求、同一规格、初始空车及每次加购两件。模型结果与实现证据独立。

```sh
node scripts/get-tlc.mjs
node scripts/snapshot.mjs
node scripts/coverage.mjs --write
node scripts/cart-model.mjs --write
uv run --no-project --python 3.12 python scripts/saleor-changes.py
uv run --no-project --python 3.12 python scripts/index-saleor.py
uv run --no-project --python 3.12 --with Django==5.2.20 python scripts/saleor-case.py
node scripts/build.mjs
npm test
```

`python -B scripts/package-reader.py` 在 `output/reader-release/` 生成独立技能、单文件阅读器、交互评审页、配套报告和工具包。脚本从解压后的技能运行自带示例，再用解压后的工具包重建 HTML，逐字节比对。

`scripts/distribute.py` 用 Python 标准库和 Git 重建项目包。按已记录提交打包两个仓库，忽略本地未提交改动、Git 日志、钩子与个人配置。`scripts/icons.mjs` 和 `scripts/subset-font.py` 仅在重新提取图标或字体子集时使用，依赖开发缓存里的 Lucide SVG 与 Noto Sans SC 字体源文件。日常构建使用随附资源。

## 许可

新阅读器的“来源与范围”列出摘录的上游版本与许可，详见 [vendor/atlas/](vendor/atlas/)。另保留 [Saleor](vendor/SALEOR-LICENSE)、[Lucide](vendor/LUCIDE-LICENSE)、[Inter](vendor/INTER-LICENSE) 和 [Noto Sans SC](vendor/NOTO-LICENSE) 的许可。图标来自 lucide-static 0.468.0，西文字体来自 @fontsource-variable/inter 5.2.5，中文字体按所用字符做了子集。
