# 同一库存案例的参考方案对照

**Invaria 0.6.0 把库存约束的检查、PR 差异、业务地图和 Agent 导航联在一起。** 本次断网重跑 AEL 0.3.0 与 Codebase Memory 0.13.0，同一处源码既可以核对读写和入口，也可以从导航回看行号。外部工具只参与对照，正式门禁对两者均无依赖。结果限于下述源码、规范和命令，不能推出全面领先。

## 同一商店的七组对照

[实验脚本](../../compiler/test/ael/market.mjs)在两个独立 Git 仓库对比每一版 `src/` 的全部字节，把规范和正常版本固定在基线上。AEL 使用 `vet`、`pin` 和 `check --strict --base good`。Invaria 执行 `pr --base good`，约束包含依赖、库存写入、入口签名和[独立行为验证](contracts.md)。下表列出实际退出码。只有实验装置执行仓库内预审过的样例，PR 门禁只校验与这次输入绑定的签名结果。

| 源码变化 | AEL | Invaria | Invaria 依据 |
| --- | ---: | ---: | --- |
| 正常购买 | 0 | 0 | 库存 12 → 9 → 9，取消后恢复 12 |
| 订单新增对账本的读依赖 | 1 | 1 | `DEPENDENCY`，checkout.ts 第 1 行 |
| reserve 增加可选参数 | 1 | 1 | `SIGNATURE`，inventory/index.ts 第 5 行 |
| 商品目录在已允许的依赖上写入 | 0 | 1 | `OWNER_WRITE`，catalog/index.ts 第 6 行 |
| 删除入口重试保护 | 0 | 1 | `TEST_FAILED`，同一订单重试后库存降至 6 |
| 仅改内部回执的存储键 | 0 | 1 | `TEST_FAILED`，入口签名没变，重试仍多扣 3 件 |
| 仅改签名中的空格和换行 | 1 | 0 | AEL 报 `drift/signature-changed`，Invaria 规范化参数格式后签名一致 |

行为检查需要独立可信的测试和签名者，复现这里只能说明测试捕获了两次扣减。AEL 本次配置只约束组件和锚点，未给它配置同等行为测试。用“同一订单重试”查原文，Codebase Memory 的 `search_code` 和 Invaria 的 `search` 均找到 inventory/index.ts 第 4 行。Invaria `find` 再按文档关联到第 5 行的 reserve，`route` 显示订单调用第 7 行、库存入口第 5 行和 balance.ts 写入第 10 行。这条检索依据明确文本和静态关系。

[七组输入摘要、数量、检索和路径](evidence/market-comparison.json) · [AEL 原始输出](evidence/market-ael.txt) · [前置规范](../../compiler/test/ael/system.k)

## 跨语言实测

对 [12 个 Git 项目和 44 个版本](evidence/reference-matrix.json) 分别运行 AEL 0.3.0 与 Invaria 0.6.0。每次创建独立的 Git 历史。C、Rust、interop、bridge 各有正常、直写、已有读依赖转写三个版本。hybrid、Django、SQLite、cgo 各补动态或间接操作与私有入口两个版本。另取[多套构建与宏、反射、跨框架、四语言账本](boundaries.md)四个项目，每个都有正常、绕写、静态不确定三个版本。AEL 先执行 `scan`、`init`、`vet`、`pin`，再用 `check --strict` 和 `--base good`。AEL 使用[受审的四组件 KCL](../../compiler/test/ael/native.k)，禁止订单依赖台账，允许目录访问台账。Invaria 使用相同的四个模块和单一写权限规则。

| 改动 | 版本数 | AEL 退出 1 | Invaria 退出 1 |
| --- | ---: | ---: | ---: |
| 通过公开入口 | 12 | 0 | 0 |
| 订单直接写入 | 8 | 3 | 8 |
| 商品目录沿用已有依赖增加写入 | 8 | 0 | 8 |
| 传出地址、动态方法或动态 SQL | 8 | 1 | 8 |
| 通过条件宏、反射或数据库客户端绕写 | 4 | 0 | 4 |
| 绕过公开入口调用内部函数 | 4 | 0 | 4 |

44 个版本中，AEL 拦下 4 个，Invaria 拦下 32 个，其中 24 个有明确违规，8 个证据不足。两者都放行全部 12 个正常版本。AEL 拦下了 C、Rust、Django 的新增订单依赖，以及 Django 的动态操作。它在此配置下检查组件依赖，目录读取台账本来就合法。因此上述数据属于不同粒度规则的案例对照，无法当成通用召回率。特别是 Invaria 对证据不足的 8 例采取阻断复核，不能将这 8 例说成确认了违规写入。

[命令和原始诊断](evidence/ael-native.txt) · [实跑程序](../../compiler/test/ael/compare-native.mjs) · [Invaria 对照输出](evidence/native-comparison.txt)

## 对同一源码建图

在十个项目的 38 个版本上，用 Codebase Memory 0.13.0 的 `index_repository` 和 `trace_path` 做双向查询。以下均为正常版本，统计以 `Reserve` 为中心的直接调用方和下游函数。附带元数据保留了 CBM 的解析状态、推断策略和置信度。索引文件计数存在工具口径差异，表中使用实际源文件数。

| 样本 | 源文件 | AEL 扫描文件 | CBM 上游 / 下游 | Invaria 上游 / 下游 |
| --- | ---: | ---: | ---: | ---: |
| [Rust → C++ → C](evidence/reference-good.json) | 6 | 5 | 0 / 1 | 1 / 1 |
| [Python → Rust → C++ → C](evidence/reference-bridge-good.json) | 7 | 6 | 0 / 1 | 1 / 1 |
| [C# 与 Python 共用原生库](evidence/reference-hybrid-good.json) | 8 | 6 | 0 / 1 | 2 / 1 |
| [Go → Rust → C++ → C](evidence/reference-cgo-good.json) | 7 | 6 | 0 / 1 | 1 / 1 |
| [Django](evidence/reference-django-good.json) | 4 | 4 | 1 / 1 | 1 / 1 |
| [SQLite](evidence/reference-sqlite-good.json) | 4 | 3 | 1 / 1 | 1 / 1 |
| [多套构建与宏](evidence/reference-native-good.json) | 7 | 6 | 0 / 1 | 1 / 1 |
| [Java 反射与接口](evidence/reference-dispatch-good.json) | 6 | 0 | 0 / 2 | 1 / 1 |
| [SQLAlchemy 与 Kysely](evidence/reference-sqlalchemy-good.json) | 5 | 5 | 1 / 1 | 1 / 1 |
| [Java、Python、Go 和 TypeScript 共享账本](evidence/reference-jdbc-good.json) | 6 | 3 | 0 / 1 | 1 / 1 |

多套构建中 Invaria 查询 `fast`，门禁同时检查默认版。CBM 返回的 `Hold` 为二跳，仅计第一跳的 `apply`。Java 样例中 AEL 的该扫描模式文件数为 0，不能把退出 0 解读成验证了 Java 规则。CBM 将 `Writer` 和 `debit` 都计入下游，Invaria 的普通调用只计 `debit`，另有经反射到达 `Reserve` 的证据。四语言账本的 CBM 结果从 Reserve 下钻到 Hold，未返回 Java 订单反射调用的上游。AEL 对这一仓库识别了 6 份源码中的 3 份。调用数本身无法衡量准确率。

C# 和 Python 使用两个本地名字调用同一 Rust 入口。Invaria 先核对外部名称、签名和唯一提供者，再连接到 C++ 和 C。另用系统工具检查符号表并[编译执行](../../compiler/test/interop-runtime.mjs)。实际部署时的动态库替换仍须由部署管理保证。三个 Python 业务样本中，CBM 同样找到了直接上下游。Invaria 进一步把 ORM 方法和 SQLite 客户端语句绑定到库存状态。

## 集成范围与取舍

| 需要 | Invaria 的选择 | 限制 |
| --- | --- | --- |
| 审核架构意图 | 吸收 AEL 的中立取证、可审提案、可信基线、独立审批。L1 声明模块、实体和入口，可增补模块依赖、分层、环、签名和独立验证条件 | 没有兼容 KCL、AEL 的规范生命周期和外部验证器体系 |
| 搜索代码 | 12 个只读 MCP 工具和 CLI 使用同一份可校验模型。支持原文、符号、逐处双向引用、路径、影响和 PR 差异查询，可选 SQLite FTS5 增量文本索引 | 没有 CBM 的持久通用代码图、任意图查询或向量检索。首次编译仍读取整棵选中源码树 |
| 可靠判定 | 复用编译器、Tree-sitter、rust-analyzer 声明宏引擎和 SQLGlot，保留真实源位置和链接依据。对已识别的受保护操作，证据不足时阻断 | 未建模的动态行为可能漏检。框架、宏和回调可能触发大量复核，详见[上游切片](interop.md#外部样本) |
| 工具互操作 | [reference](../../compiler/reference.mjs) 在临时目录还原同一源码，独立调用 AEL 与 CBM。正式流水线无需安装二者 | 外部结果用于比较，不能直接充当所有权证明，也不会替门禁放行 |

安装对应版本的可信二进制并置于 PATH，或设置 `INVARIA_AEL`、`INVARIA_CBM`。对照命令可以断网运行。

```sh
npm run demo:cgo
node compiler/cli.mjs reference stock Reserve --model output/cgo/model.json
unshare -Ucn npm run test:references
```

[构建引擎](boundaries.md#复现工具与运行测试)使用已锁定的 [ra_ap_mbe](https://docs.rs/ra_ap_mbe/0.0.273/ra_ap_mbe/) 和 [cfg-expr](https://docs.rs/cfg-expr/0.18.0/cfg_expr/) 处理 Rust 宏匹配和条件求值。C/C++ 通过 [Clang 预处理记录](https://clang.llvm.org/doxygen/classclang_1_1PreprocessingRecord.html)追溯位置。Java 分派使用 [Elements.overrides](https://docs.oracle.com/en/java/javase/21/docs/api/java.compiler/javax/lang/model/util/Elements.html)，Go 用 [go/types](https://pkg.go.dev/go/types) 核对方法集。这些已有实现负责语言本身的语义。项目仍需自己判断仓库中的接收者、表名、所有者和入口能否唯一绑定。

## 原始 TypeScript 案例的 AEL 实跑

阅读 [AEL](https://ael.sh/)、[onboarding](https://github.com/0xff-ai/ael/blob/v0.3.0/handbook/onboarding.md)、[workflow](https://github.com/0xff-ai/ael/blob/v0.3.0/handbook/workflow.md) 和随版本提供的 `ael doc onboarding`、`ael doc commands`、`ael doc workflow`。分别用 Linux CLI [0.3.0 日志](evidence/ael-0.3.txt) 与 [0.2.0 日志](evidence/ael-0.2.txt) 离线验证。AEL 的 [最小对照规范](../../compiler/test/ael/system.k) 只用于实验，未接入生产编译器。它绑定六个组件、两个入口，禁止订单依赖台账，允许商品目录读取台账。

| 同一组源码变化 | AEL 对照规范 | Invaria |
| --- | --- | --- |
| 正常及修复 | strict 检查均为 0 | 均为 0 |
| 订单新增直写 | forbidden-dep 在导入行 1，退出 1 | OWNER_WRITE 在调用行 9，退出 1 |
| 订单动态选择写方法 | 由同一导入禁令拦截 | 动态访问行 8 标为 unknown 并拦截 |
| 只放宽规则 | 默认检查退出 3。允许编辑后候选检查为 0，diff --fail-on-breaking 对删除禁令返回 1 | 候选诊断为 0，原违规仍在，退出 1 并另报审批 |
| 商品目录沿用已有许可、增加 stock.set | strict 和 breaking diff 均为 0 | 写入行 6 被拦截 |

结论只适用于上述绑定和命令。不能据此断言 AEL 的所有扩展都无法表达写约束。复用了先扫描、再起草、人审、离线检查和保护目标分支的思路。AEL 0.3 的 vet、pin、contract 适合更完整的架构意图、签名和验证器管理。本轮直接对比可信规则下的两棵源码树，不增加 KCL 和守护进程。复跑时将对应的 ael 可执行文件放入 PATH，运行 `unshare -Urn node compiler/test/ael/compare.mjs`。

## 源码事实

- [TypeScript Compiler API](https://github.com/microsoft/TypeScript/wiki/Using-the-Compiler-API) 已直接集成。Program 负责解析，TypeChecker 解析别名、导出与签名，Invaria 绑定受保护实体、判别读写、折叠模块和生成诊断。[Tree-sitter](https://tree-sitter.github.io/tree-sitter/) 可复用仓库历史语法层，AEL 的扫描也提供语法锚点。[五语复验](evidence/cst-facts.txt)中，Tree-sitter 0.25.2 成功解析 20 个样例文件。Java 缺分号时根节点会报告错误，仅遍历命名子节点却看不到缺失的分号。语法树适合结构定位，符号绑定、别名传播和访问语义仍需要额外证据。
- [SCIP](https://github.com/scip-code/scip) 适合交换跨工具的定义和引用。[实跑记录](evidence/scip.txt) 使用 scip-typescript 0.6.2 在样例副本上建索引并解码，得到 12 个文档。checkout 第 7 行和库存入口第 5 行指向相同的 reserve 符号。记录中的范围从 0 开始。[再次解码同一索引](evidence/scip-roles.txt)时，两处 get、两处 set 的 stock 引用都得到 `symbolRoles=0`。尽管 [协议含有读写角色](https://github.com/scip-code/scip/blob/main/scip.proto)，此索引仅凭角色不足以判定写入。
- [codebase-memory-mcp](https://github.com/DeusData/codebase-memory-mcp) 0.13.0 的普通 Linux 二进制需要更高版本的 GLIBC，换用上游 portable 构建后离线建图成功。[原始 CLI 记录](evidence/cbm.txt) 中 trace_path 从 reserve 找到了 checkout、submit 和 hold、available 等节点。它还报告了 7 个未解析调用。各工具计数口径不同，未将图谱节点数当作覆盖率。通用图查询有探索价值，本轮门禁无需另起持久索引服务。

## 多语言前端如何取舍

在同一类库存代码上，三组调研分别核对了通用代码图、原生语义工具和 Python 名称绑定。实现沿用 [代码属性图](https://docs.joern.io/code-property-graph/) 按前端汇入公共图的思路，保留源位置和显式未知项。没有把 Joern 部署为运行时服务。下面区分实际接入的工具与仅作为对照的工具。

| 前端 | 直接复用 | 实测后保留在 Invaria 的工作 |
| --- | --- | --- |
| TypeScript、JavaScript | 同一个 TypeScript Program，开启 allowJs、checkJs，复用签名、命名空间、别名和 JSDoc 推断 | 限定虚拟模块树，跟踪不可变引用，区分取值、改写和接收者外泄。混合样例从 checkout.ts 跳到 web.js |
| Python | [CPython AST](https://docs.python.org/3.12/library/ast.html) 和仓库已有的 [Project、Scope、module_index](../../skills/invaria-flow/scripts/facts_python.py) | [LibCST、Jedi、Pyright 和本仓库解析器探针](evidence/python-probe.txt) 中，局部 alias 可定位到赋值行，仍要沿其右侧追到原始字典。适配器在访问前解析显式转导出与单赋值别名，转换 UTF-8 字节列 |
| Java | [JavacTask](https://docs.oracle.com/en/java/javase/21/docs/api/jdk.compiler/com/sun/source/util/JavacTask.html) 与 Trees.getElement | 通过 JDK 源文件启动器调用 parse、analyze，禁用注解处理。对可写视图、方法引用、重载歧义保守阻断 |
| Go | [go/parser](https://pkg.go.dev/go/parser)、[go/types](https://pkg.go.dev/go/types) 和[虚拟包导入](../../compiler/adapters/go/main.go) | 按 types.Object 识别包变量、局部别名、索引更新和内置 delete、clear。保留类型错误和物理行号，无需加载目标 go.mod |
| C、C++ | [libclang](https://clang.llvm.org/docs/LibClang.html) 的 AST、USR、类型、链接属性、预处理与虚拟文件系统 | 只解析固定目标和头文件，处理别名、容器和 C ABI。复杂间接调用仍可能未解析 |
| Rust | [Tree-sitter](https://tree-sitter.github.io/tree-sitter/) 与 [Rust 外部块规范](https://doc.rust-lang.org/reference/items/external-blocks.html) | 在源码树绑定 use、静态状态和显式 FFI 声明。未调用 Cargo 或过程宏，无法替代 rustc 的类型推断 |
| C#、Kotlin、Scala、Swift、Dart、PHP、Ruby、Lua | 各自的 Tree-sitter 语法 | 复用一份声明表、局部作用域和操作分类，再按语言处理命名空间、容器操作与别名。覆盖范围见[各语言说明](interop.md#语言能力) |

判定依据见 [首批适配器测试](../../compiler/test/adapters.mjs)、[扩展测试](../../compiler/test/extended.mjs) 与 [跨语言测试](../../compiler/test/interop.mjs)。SCIP 的实验只跑了原 TypeScript 样例。Codebase Memory 的实跑范围见上面的 10 个项目，未将各工具的局部结果外推到全部语言。
