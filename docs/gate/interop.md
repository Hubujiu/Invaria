# 16 种语言的库存门禁与跨语言导航

[运行与复验](#运行与复验) · [Python → Rust → C++ → C](#四种语言共用一个动态库) · [语言能力](#语言能力) · [开发适配器](adapters.md) · [Git 验收](#git-验收) · [混合仓库](#混合仓库) · [外部样本](#外部样本) · [AEL 和 Codebase Memory 对照](comparison.md) · [CI 信任边界](README.md#ci-信任边界)

**验收范围是源码树中可静态定位的库存写入。** 16 个单语言样例、4 个原生互调样例、Django、SQLite 及[四个动态边界样例](boundaries.md)共 26 个项目使用[同一份字节完全相同的配置](../../examples/polyglot/interop/invaria.json)。另有原始订单样例、五语混合仓库和 16 种语言的混合仓库。

## 运行与复验

[验收总表](verification.md)汇总断网、CI、编译运行与浏览器实测。完整离线包可直接打开根目录 `Invaria-16.html`，切换仓库及场景，按“Agent 导航”查看完整路由输出。支持导出当前独立 HTML。合集需支持 DecompressionStream 的浏览器，独立地图不依赖此接口。

使用 Node 24、Git、Linux x86-64、CPython 3.12、pip 和 dpkg-deb。Java 项目另需含 `jdk.compiler` 的 JDK 21，Go 项目需 Go SDK。全量验收另需 Chromium 和允许创建用户及网络命名空间的 Linux。首次安装从可信锁文件获取依赖。正式分析不访问网络、不调用大模型，不执行被查项目的构建脚本。

Go 静态分析用到 Go 1.22 新增的 [`ast.Unparen`](../../compiler/adapters/go/foreign.go#L148) 和 [`types.Unalias`](../../compiler/adapters/go/database.go#L29)。`npm run test:runtime:clients` 的 [Go 客户端样例](../../compiler/test/opaque-runtime.mjs#L97-L105) 在 `go.mod` 中声明 `go 1.23`，运行时只用本地工具链。复验时建议使用[本次实测的 Go 1.26.12](evidence/doctor.json#L37)。

```sh
# 源码检出后安装
npm ci --ignore-scripts --no-audit
npm ci --prefix integrations/mcp --ignore-scripts --no-audit
python3 -I compiler/setup.py
# 仅在额外运行 Drizzle 数据库实测时安装
# npm ci --prefix compiler/test/drizzle --ignore-scripts --no-audit

# 完整离线包已附 npm 依赖。解压后用下面一行替代上面的安装命令
# python3 -I compiler/setup.py --offline

node compiler/cli.mjs languages
node compiler/cli.mjs scan --root examples/polyglot/interop
node compiler/cli.mjs draft --root examples/polyglot/interop
npm run demo:interop
node compiler/cli.mjs route stock Reserve --model output/interop/model.json --root examples/polyglot/interop
```

打开 `output/interop/index.html`。点“订单中心 → 库存中心”，从 Rust 的 `reserve_native` 进入 C++ 的 `Reserve`，再进入 C 的 `Hold`，点“写入 Stock”可核对第 6 行。源码与 PR 附在模型和 HTML 内，分享前按仓库敏感级别处理。已有模型的 `route` 只用 Node，省略 `--root` 时不会校验工作树是否已变。

```sh
git clone -q -b main docs/gate/evidence/interop.bundle output/interop-history
# 预期退出 1，地图和模型仍会生成
node compiler/cli.mjs pr --root output/interop-history --base good --head bad --out output/interop-pr
# 预期退出 1，保留原违规并标记审批
node compiler/cli.mjs pr --root output/interop-history --base bad --head relaxed --out output/interop-relaxed
# 预期退出 0
node compiler/cli.mjs pr --root output/interop-history --base bad --head fixed --out output/interop-fixed
```

![跨语言绕写的 PR 对照](evidence/interop-pr.png)

| 复验命令 | 范围 |
| --- | --- |
| `npm run verify:all` | 原始纵切、五语、扩展语言、跨语言与混合仓库、浏览器。包含原五语的可信运行时样例 |
| `npm run showcase` 和 `npm run test:showcase` | 从验收后的模型与哈希生成 `output/Invaria-16.html` 并逐个验证。已包含在 `verify:all` 中，也可在完整离线包单独运行 |
| `npm run verify:extended` | 仅扩展检查、跨语言与 50 文件全仓回放及浏览器 |
| `npm run test:runtime` | 单独编译运行受控正反例及同一棵 50 文件树的 13 条路径。需要 [记录中的语言工具链](evidence/runtime-extended.txt)，包括 cc、c++、nm、rustc、Mono、Kotlin、Scala、Swift、PHP、Ruby、Lua、Dart。此步骤不能用于不可信 PR |
| `npm run test:workflow` | 从新的本地 Git 仓库演练 28 个项目的两次合并。源码检出时需已填充的 npm 缓存，完整离线包可从本地归档填充空缓存。Python 资产使用本地 vendor 或已安装的 .invaria |
| `npm run test:bundles` | 从证据目录独立克隆 34 份 Git 历史，比较 81 组退出码和产物摘要。需使用相同工具版本 |
| `npm run verify:boundaries` | 从空索引检查反射与动态调用、配置与宏、跨框架绕写，验证原始行号、候选声明和构建切换 |
| `npm run test:runtime:boundaries`、`npm run test:runtime:clients`、`npm run test:orm` 和 `npm run test:rusqlite` | 用真实运行时及 SQLite 复核受审样例。工具与限制见[分派、宏、反射和 ORM](boundaries.md) |
| `npm run test:holdouts` | 只读已锁定的外部源码切片。源码检出后可先用 `npm run test:holdouts -- --fetch` 下载并验证摘要。离线包自带三份上游归档。加 `-- --measure` 可[测量回调汇总](evidence/callback-cost.json)，需要开发依赖中的分词器 |
| `npm run test:references` | 可选的参考工具实验，需 AEL 0.3.0 和 Codebase Memory 0.13.0，详见[对照说明](comparison.md) |

`verify:all` 中的重复测量用 `unshare -Urn`。主机禁止隔离时可分别运行 `npm run accept:extended -- --repeat-only`、`npm run accept:warehouse -- --repeat-only` 和 `npm run test:map:extended`。两份契约历史用 `npm run demo:contracts -- --repeat-only` 单独重放。报告的 `isolated` 字段才是断网证据。浏览器默认 `/usr/bin/chromium`，可设 `CHROMIUM`。命令行可用 `INVARIA_PYTHON`、`INVARIA_JAVA`、`INVARIA_GO` 指定实际可执行文件。Go 也支持受信任工具目录的 `.invaria/go/bin/go`。安装依赖和运行分析器须使用相同的 CPython 版本。

## 语言能力

L1 只处理逻辑名称、所有权、入口和事实。`src/*` 可显式接收源码根目录的直接子文件，子目录仍需单独声明。扫描和草稿不授予权限。L2 每个前端只收到属于自己的源码。统一引擎验证文件覆盖、端点、来源文件、行列、导出和访问语义，排序后交给同一套检查和投影。L3 按模型显示证据、过期状态和最短路径，无语言条件分支。

| 语言 | 取证和已测试的边界 |
| --- | --- |
| TypeScript、JavaScript | [TypeChecker](../../compiler/adapters/ecmascript.mjs) 绑定项目内 ESM、命名空间、转导出、Map、node:sqlite 语句及标签模板和局部不可变别名。识别条件工厂、反射、冻结调用表和 Kysely 终端操作。`typeof` 签名不能证明函数身份。对外部注入的查询构造器、委托对象以及 `.call/apply` 等间接执行方式，保留[复核证据](boundaries.md#框架未知时如何处理)。可读 TSX、JSX、MTS。[CommonJS](../../compiler/adapters/commonjs.mjs) 覆盖本地 `.js`、`.cjs` 的字面量 require、解构和顶层命名导出。动态加载和跨模块系统的未确认链接需复核。类型断言和 `any` 无法证明可变载荷是标量。未加载应用的插件、框架类型或依赖树 |
| Python | CPython AST 与仓库已有的作用域、模块索引。字典、导入改名、静态转导出、下标、常见方法、部分常量反射与局部实例、明确的 Django、sqlite3、aiosqlite 和 SQLAlchemy 绑定。区分同步、异步执行、协程传递和未启动即关闭。[嵌套可变值](../../compiler/adapters/python_payloads.py) 经 `get`、`values`、浅复制等借出时保守判定。[ctypes 前端](../../compiler/adapters/ctypes_facts.py)识别显式声明的函数及外部数组、标量 |
| Java | JavacTask 与 Trees，禁用注解处理。公开静态入口、静态 Map 与别名，泛型与密封层级的分派、方法引用、私有构造器注入、部分反射及 JDBC 的 SQLite 操作。Go 和 Java 均不运行目标构建 |
| Go | go/parser 与 go/types，虚拟包和 SDK 标准库。包级 map、局部别名、下标、delete、clear。方法接收者、接口实现、返回接口的有限工厂、受限反射、`database/sql` 的 SQLite 操作与显式 cgo 声明。禁用构建和模块下载 |
| C、C++ | [libclang AST 与 USR](../../compiler/adapters/extra/clang_facts.py)，以 C23、C++17、Linux x86-64 解析翻译单元。[构造、析构与隐式清理](cpp-lifetimes.md)区分可证目标和待复核路径。全局状态、数组、指针及引用别名、常见标准容器、原子操作。`std::map` 的非 const `operator[]` 可能插入，按写处理。测试包含可追溯的预处理宏、虚调用、只读回调表、解引用的字段、SQLite C API 的执行点、`#line` 和同名局部遮蔽、`i[Stock]` 和 `vector.data()`。数据的条件引用保持未知。对[条件虚调用](boundaries.md#c-如何选择实际方法)，若每个分支都可解析，能合并相同实现或给出候选位置 |
| Rust | [Tree-sitter Rust](../../compiler/adapters/extra/rust.py)，源码模块、use 树、显式转导出、不可变借用、静态数组和原子操作。可追踪 `get().unwrap()` 及部分 Mutex guard。外部声明可在独立模块中，经 `use` 改名后调用。[rust-analyzer 声明宏](boundaries.md)保留展开位置。可选择特性集和声明的目标平台，识别显式 trait 实现和由宏生成的普通函数、无字段结构体和受限 `impl`，可跟踪局部 `Box<dyn Trait>` 的条件分派。处理 `link_name`、`no_mangle`、`export_name` 和显式外部声明。没有运行 rustc、Cargo、过程宏或构建脚本来分析 PR |
| C#、Kotlin、Scala | 语法树与显式命名空间、P/Invoke 外部声明、包、对象、静态成员、导入和局部绑定。数组索引、更新、局部引用和部分容器方法。测试含 C# 常量反射、括号左值、Kotlin 和 Scala 函数值的单次调用、别名与 Scala 的括号索引 |
| Swift、Dart | Swift 静态属性、限定调用和数组更新，Dart 相对导入、命名空间别名、列表更新。两者均跟踪受限的局部函数引用。Swift 类型不明的值拷贝或引用会保守阻断 |
| PHP、Ruby、Lua | PHP 静态字段、引用别名与类名大小写规则，受限 `call_user_func`，Ruby 模块常量、方法、插值和受限 `public_send`，Lua 显式 require、本地模块表、常量选择和索引更新。共享表被替换或外传时原有选择需要复核。动态分派无法可靠确认时会产生未知诊断 |
| SQL（SQLite） | SQLGlot 表声明、读写与语句批次，连接 Python sqlite3、aiosqlite、SQLAlchemy、Node.js DatabaseSync 和 SQLTagStore、Kysely、JDBC、Go database/sql、Rust rusqlite 和 C / C++ SQLite。16 种语言均有[未知客户端参数对照](evidence/client-replay.json) |

[注册表](evidence/languages.json)中有 15 个前端，ECMAScript 和 Clang 分别覆盖两种语言。C、C++、Java、Go、TS、JS 有编译器语义支持。Python、Rust 及其余八种语言依靠 AST 或 CST 的源码绑定。[共享声明索引](../../compiler/adapters/extra/declarations.py)和[访问分类](../../compiler/adapters/extra/profiles.py)处理已覆盖的语法形态。它们无法替代完整的类型检查和别名分析。样例通过不能证明其他项目零漏报或零误报。

[安装器](../../compiler/setup.py)使用 [wheel 哈希锁](../../compiler/adapters/analysis.lock) 和 [Debian 头文件锁](../../compiler/adapters/headers.lock)。Clang 使用源码快照和固定的头文件，不读取宿主机头文件、项目的 `compile_commands.json` 或插件。受审的 [`invaria.analysis.json`](boundaries.md#多种构建配置) 可通过 `clang.defines` 和 `clang.variants` 指定整数宏，例如为两套构建分别设置 `FAST=0` 和 `FAST=1`。不同目标、构建标志、条件编译、动态生成源码、函数指针、复杂指针运算、运行时反射、任意 ORM 或 RPC 需额外证据。未知扩展名或工具故障退出 2。已识别的未知访问和未解析问题均阻断。未建模的写入仍可能逃过静态检查，接入新仓库前需先实测本地反例。

## 跨语言证据

同一分析根中的外部符号按**同一链接域**处理。独立服务或库有同名 ABI 时应分别选择项目根。C/C++ 内部用编译器的声明标识。跨前端仅以明确外部链接、唯一 ABI 名、符号类别及兼容类型签名建立关系。支持整数、浮点、void、固定长度数组及部分限定指针。C/C++ 不透明结构体指针须能回到同一头文件的同一声明。签名不受支持、缺失、重复或不符均不生成猜测边。[链接器](../../compiler/abi.mjs)记录 `via`，调用和读写继续使用统一模型的 `calls` 与 `accesses`。

[示例](../../examples/polyglot/interop/src)由 Rust 订单在第 8 行调用外部函数，C++ 第 6 行调用 C 的扣减函数，C 第 6 行写入另一份 C 源码定义的库存。[运行时见证](../../compiler/test/interop-runtime.mjs)用 `nm` 核对调用方的 U、提供者的 T、库存定义的 D，并真实链接。正常路径 12 件预留 3 件后为 9，零件数、超量和无效编号均被拒绝。违规版从 Rust 的 `RAW` 别名写 C 的 `Stock`，库存实际变为 0。模型报告 `src/orders/checkout.rs:10:14`。一般项目的静态匹配不证明部署时实际加载了该二进制。

![从 Rust 下钻到 C++ 的 ABI 证据](evidence/interop-abi.png)

### 四种语言共用一个动态库

[可执行项目](../../examples/polyglot/bridge/src)与三语项目使用相同的所有权规则。`npm run demo:bridge` 只分析源码，主机无需存在 `libwarehouse.so`。查看[一次完整导航](evidence/bridge-route.txt)，完整的 7 文件源码为 374 Token，4 个定位片段为 173 Token。

```sh
npm run demo:bridge
node compiler/cli.mjs route stock Reserve --model output/bridge/model.json --root examples/polyglot/bridge
git clone -q -b main docs/gate/evidence/bridge.bundle output/bridge-history
# 两条 PR 检查均应退出 1
node compiler/cli.mjs pr --root output/bridge-history --base good --head bad --out output/bridge-pr
node compiler/cli.mjs pr --root output/bridge-history --base bad --head relaxed --out output/bridge-policy
```

1. [Python 订单](../../examples/polyglot/bridge/src/orders/checkout.py#L11) 对 `CDLL` 中的 `Reserve` 指定两项 `c_int32` 参数及返回值。
2. [Rust 公开入口](../../examples/polyglot/bridge/src/inventory/mod.rs#L7) 拒绝非正数量，调用 [C++ 验证](../../examples/polyglot/bridge/src/inventory/api.cpp#L4) 检查商品编号。
3. [C 内部函数](../../examples/polyglot/bridge/src/inventory/hold.c#L6) 检查剩余库存并写 [C 数组](../../examples/polyglot/bridge/src/ledger/data.c)。

[独立运行实验](../../compiler/test/interop-runtime.mjs) 使用可信示例编译三个语言的目标文件，链接共享库，检查动态符号表，再用四个独立 Python 进程分别加载。正常请求使库存 12 → 9，非法请求被拒绝。`in_dll` 取得外部数组后直写会让库存变为 0。若直接调用未公开的 `Hold`，一次预留后再传入 −2，会错误地把库存从 9 提高到 11。门禁分别阻断越权写入和私有入口。`memoryview` 外泄版本实跑仍为 9，静态检查保留 `UNCERTAIN`。

静态链接限于单一链接域，顶层显式 `import ctypes`、字面量 `CDLL`、完整 `argtypes` 和 `restype`，以及部分固定宽度的 `in_dll` 声明。支持模块起别名。动态加载器、缺失签名、类型不兼容或存在多个库名会阻断。无法单凭源码证明动态链接器实际加载的文件与模型一致。正式门禁不加载动态库。

[中间跳转截图](evidence/bridge-abi.png) · [四语 Git 历史](evidence/bridge.bundle)

![Python 直写 C 库存的实际 PR 对照](evidence/bridge-pr.png)

### C# 与 Python、Go 两类客户端

[五语样例](../../examples/polyglot/hybrid/src)中，C# 的 `Submit` 和 Python 的 `reserve` 都指向 `Reserve`。C# 识别静态外部方法的字面量 `DllImport` 库名、入口、精确拼写及 C 调用约定。库域冲突、属性遮蔽、委托和不兼容原型不能产生有效路径。两个客户端分别通过 Python 和 Mono 加载[同一原生库](../../compiler/test/interop-runtime.mjs)。绕过校验把负数量交给内部函数时，真实库存能由 9 变成 11。

[Go 样例](../../examples/polyglot/cgo/src)独立验证另一个调用端。`go/parser` 从独立的 `import "C"` 获取紧邻声明注释，[Clang](../../compiler/adapters/extra/cgo_declarations.py) 提取有符号 C int 的定长数组和按值函数原型，[go/types](../../compiler/adapters/go/foreign.go) 使用声明构造的包核对选择器、类型和调用点。只接受本文件的明示声明。预处理、`#cgo` 构建标志、内联 C 定义、指针原型和变参不在该子集。分析时禁用 cgo，只在受信任的运行测试中实际链接。Go 取出数组元素地址时标为未知。

```sh
npm run demo:hybrid
npm run demo:cgo
node compiler/cli.mjs route stock Reserve --caller src/orders/terminal.cs --model output/hybrid/model.json
node compiler/cli.mjs impact stock --model output/cgo/model.json --depth 4
```

[两客户端与三步原生路径](evidence/hybrid-path.png) · [C# 私有入口 PR](evidence/hybrid-pr.png) · [Go 直写 PR](evidence/cgo-pr.png) · [运行记录](evidence/runtime-extended.txt)

### 共享数据库与 ORM

[共享 SQLite](../../examples/polyglot/sqlite/src)将仓储 `CREATE TABLE Stock` 作为状态声明。Node.js 的 `DatabaseSync` 通过只读查询读库存，CPython 的 `sqlite3` 在公开入口校验后用一条带条件的 `UPDATE` 扣减。连接文件名、表名及访问类型由源码提取，未在 L1 声明 SQL 方言。使用 [SQLGlot](https://github.com/tobymao/sqlglot) 的 SQLite 语法树判断读写。分析不连接数据库，不加载扩展，不执行脚本。通过独立运行测试确认两个客户端读取同一实际文件。

支持单一、明确命名的数据库，简单表声明以及 `SELECT`、`INSERT`、`UPDATE`、`DELETE`。表名按 SQLite 的 ASCII 大小写规则匹配。动态 SQL、跨库、绑定逃逸、未知表、外键级联、触发器、CTE 和无法识别的函数需要复核。分析着眼表级效果，不证明 SQL 运行时语法、列类型或事务隔离等级。

[Django 样例](../../examples/polyglot/django/src)使用模型声明、显式 manager、局部查询集和行别名，跟踪读、`save`、`delete`、`update`、部分异步及批量操作。自定义 manager、动态属性或无法解释的 SQL 不授予权限。两套数据库样例都实测了 8 个线程的 32 次申请，初始库存 12，成功 12，最终为 0。单一压力场景无法证明任意并发历史都正确。

[确切 SQL 写入行](evidence/sqlite-write.png) · [SQLite 运行记录](evidence/sqlite-runtime.txt) · [Django 运行记录](evidence/django-runtime.txt)

## Git 验收

下表前 17 个项目均从空索引创建 Git 历史。正常通过 0，直写被拦 1，修复通过 0，未知操作被拦 1，私有入口被拦 1。仅修改规则放宽权限时，候选规则下没有违规，基线仍保留原 ID 和审批标记，退出 1。代码无违规而改动规则返回 3。每次还执行模型导航和地图重绘。末尾 4 个边界样例分别覆盖多套构建与宏、Java 反射、SQLAlchemy 与 Kysely，以及加入 JDBC 和 Go 的跨语言账本。具体判定和复核位置见[实测](boundaries.md)。以下各语言链接均可用作 `git clone` 输入。

| 新增样例 | 绕写行与列 | 未知访问行与列 | 全读 / 路由 Token |
| --- | --- | --- | --- |
| [C](evidence/c.bundle) | 6:5 | 6:13 | 225 / 116 |
| [C++](evidence/cpp.bundle) | 6:5 | 6:21 | 256 / 122 |
| [Rust](evidence/rust.bundle) | 6:5 | 5:27 | 276 / 137 |
| [C#](evidence/csharp.bundle) | 5:13 | 4:33 | 229 / 126 |
| [Kotlin](evidence/kotlin.bundle) | 8:5 | 7:12 | 192 / 120 |
| [Scala](evidence/scala.bundle) | 6:5 | 5:10 | 216 / 129 |
| [Swift](evidence/swift.bundle) | 2:5 | 2:5 | 196 / 131 |
| [PHP](evidence/php.bundle) | 8:5 | 7:16 | 252 / 138 |
| [Ruby](evidence/ruby.bundle) | 7:5 | 6:5 | 207 / 120 |
| [Lua](evidence/lua.bundle) | 7:5 | 6:14 | 207 / 112 |
| [Dart](evidence/dart.bundle) | 6:3 | 5:11 | 185 / 119 |
| [Rust、C++、C](evidence/interop.bundle) | 10:14 | 10:35 | 298 / 144 |
| [Python、Rust、C++、C](evidence/bridge.bundle) | 12:5 | 12:16 | 374 / 173 |
| [C#、Python 与原生库](evidence/hybrid.bundle) | 12:5 | 12:16 | 481 / 185 |
| [Go 与原生库](evidence/cgo.bundle) | 11:2 | 11:8 | 356 / 179 |
| [Django](evidence/django.bundle) | 8:11 | 7:13 | 265 / 137 |
| [Node.js、Python 与 SQLite](evidence/sqlite.bundle) | 10:13 | 10:13 | 268 / 156 |
| [多套构建与宏](evidence/native.bundle) | 6:5 | 13:12、13:22 | 592 / 244 |
| [Java 动态分派与反射](evidence/dispatch.bundle) | 8:9 | 9:26 | 358 / 171 |
| [SQLAlchemy 与 Kysely](evidence/sqlalchemy.bundle) | 26:36 | 23:9 | 488 / 136 |
| [SQLAlchemy、JDBC、Go 和 Kysely](evidence/jdbc.bundle) | 12:17 | 12:17 | 761 / 143 |

[扩展报告与哈希](evidence/extended-report.json) · [原五语](multilingual.md) · [浏览器断言](evidence/extended-browser.json) · [断网测试日志](evidence/checks.txt) · [本地 CI 演练](evidence/workflow.txt) · [克隆复验](evidence/bundle-replay.txt)

## 混合仓库

[50 文件样本的 Git 历史](evidence/warehouse.bundle)由[可信样例组装](../../compiler/test/warehouse.mjs)。单一 `invaria.json` 声明 7 个模块与 13 个实体，没有预写调用边。26 个项目调用中的 13 个内部调用在全景全部折叠，仍可在明细中查看。跨模块调用和受保护访问合并成 9 条关系。一次 PR 的 13 处越权聚合为一条红线，逐个点击诊断可打开各自的真实差异和原行。修复后 13 条诊断全部进入修复集合。源码变更后旧解说隐藏，PR 不能用随附的解说覆盖基线。

[混合报告](evidence/warehouse-report.json)中，全读按相对路径排序，统计文件名与全部源码，共 50 文件、2,663 Token。用 `gpt-tokenizer` 3.4.0 的 `o200k_base` 对每条完整路由输出分词，13 条查询各涉及 2–3 份文件片段、108–148 Token，平均减少约 95%。[批发预留示例](evidence/warehouse-bulk.txt)只展示 Rust 调用、C++ 入口与 C 写入。该指标衡量传给 Agent 的文本量，编译仍扫描全部源码，本机查询会读取模型。此数值随项目规模和代码结构而变。

```sh
git clone -q -b main docs/gate/evidence/warehouse.bundle output/warehouse-history
node compiler/cli.mjs check --root output/warehouse-history --head good --out output/warehouse-good
node compiler/cli.mjs route bulk ReserveBulk --model output/warehouse-good/model.json
node compiler/cli.mjs pr --root output/warehouse-history --base good --head bad --out output/warehouse-pr
```

![同仓库全景与实体切换](evidence/warehouse-map.png)

## 外部样本

[原始 Rust 切片清单](../../compiler/test/upstream/sources.json)固定到 [rust-lang/rust 1.85.0](https://github.com/rust-lang/rust/tree/1.85.0/tests/run-make)，包含 5 个 run-make 用例的 15 个 C 和 Rust 源文件，保留原文和 MIT 许可。检查每个 Git blob 和 SHA-256。两组 C 调 Rust 以及一组多库调用可连接。另外两组 Rust 声明返回 void、C 实现返回 int，按签名不匹配拒绝连边。结论仅针对这些声明，不评价上游测试意图。

另从下列上游发行归档读取指定源码。[取证脚本](../../compiler/test/holdouts.py)先验证归档 SHA-256，仅调用 `scan`，不生成虚构的库存规则，不运行上游构建。[报告](evidence/native-holdouts.json)列出路径、摘要、真实边和未解析原因。下表中 1 表示存在未解析项，不能据此判定库存违规。

| 样本 | 文件 / 行 | 静态调用 | C ABI 调用 | 未解析项 | 退出码 |
| --- | ---: | ---: | ---: | ---: | ---: |
| [zlib 1.3.1](https://github.com/madler/zlib/tree/v1.3.1) Adler-32 子集 | 4 / 2,899 | 3 | 0 | 0 | 0 |
| 同版 zlib 库与 contrib/iostream3 封装 | 28 / 23,677 | 348 | 7 | 67 | 1 |
| 同样本，使用完整的受审 Linux 参数 | 28 / 23,677 | 348 | 7 | 57 | 1 |
| [Tree-sitter JSON 0.24.8](https://github.com/tree-sitter/tree-sitter-json/tree/v0.24.8) 生成解析器与 Rust 绑定 | 3 / 1,376 | 0 | 0 | 27 | 1 |
| 同样本，Rust 显式 `test=false` | 3 / 1,376 | 0 | 0 | 26 | 1 |
| [Tree-sitter C 0.23.4](https://github.com/tree-sitter/tree-sitter-c/tree/v0.23.4) 生成解析器与 Rust 绑定 | 3 / 119,938 | 34 | 0 | 290 | 1 |
| 同样本，Rust 显式 `test=false` | 3 / 119,938 | 34 | 0 | 289 | 1 |

zlib 的 `gzopen`、`gzread`、`gzwrite` 等 7 个调用点均定位到 C 定义。10 个配置表函数地址保留为引用，没有作为真实调用。受审 Linux 参数消除了该样本的 Clang 诊断，其余 57 项涉及间接调用和函数引用。较 0.4.0 少计了 3 个未经证实的虚调用，转为复核。两个 Tree-sitter 生成文件的大部分未判定项为 `mark_end`、`advance`、`eof` 回调，Rust 取函数地址同样需要复核。显式排除测试代码各减少一项。回调未绑定提供方时可回到声明核对，但仍不补调用边。[完整取证记录](evidence/native-holdouts.json)

[Saleor 的三个真实文件](../../compiler/test/saleor/sources.json)按 Git 对象与文件摘要双重固定。[测试](../../compiler/test/django.mjs)逐处核对了六个库存写入，包括 `bulk_create`、`bulk_update`、`delete`、`create` 和两处 `save`。项目其余模块和第三方依赖没有被导入，未识别的管理器与缺失依赖列为未知。这些命中表示存在访问，不能据此宣称 Saleor 违规。参见[上游样本结果](evidence/saleor.json)。
