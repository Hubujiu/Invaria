# 分派、宏、反射与数据库框架的判定边界

四个[示例仓库](../../examples/boundaries)和原来的单一库存样例共用同一份 [L1 规则](../../examples/boundaries/native/invaria.json)。宿主语言、构建参数、调用边和业务解说都不用填进规则。**只有库存中心能写库存，其他模块必须经公开入口 `Reserve`。**

| 真实调用 | 绕写 PR 的首个违规点 | 证据尚不充分时 |
| --- | --- | --- |
| [Rust → C++ → C](evidence/native-path.png) | [快速版商品查询](evidence/native-pr.png)在 `src/catalog/available.c:6:5` 借宏扣库存，定义在 `src/ledger/operations.h:6:9` | [开放回调](evidence/native.bundle)在 `available.c:13:12` 未知，另在第 22 列记录库存地址传出 |
| [Java 反射与泛型接口](evidence/dispatch-path.png) | [订单模块](evidence/dispatch-pr.png)通过反射取出账本再清空，实际清空在 `src/orders/Checkout.java:8:9` | [运行时选择](evidence/dispatch-options.png)在 `Checkout.java:9:26` 待核实，链接到第 7 行的条件和两个候选方法 |
| [Python SQLAlchemy 与 TypeScript Kysely](evidence/orm-path.png) | [商品查询](evidence/orm-pr.png)对同一物理表执行更新，终端在 `src/catalog/view.ts:26:36` | [动态表名](evidence/sqlalchemy.bundle)在 `view.ts:23:9` 触发复核 |
| [Python 建表、Java 写入、Go 和 TypeScript 查询](evidence/jdbc-path.png) | [运营报表](evidence/jdbc-pr.png)在 `src/catalog/Report.java:12:17` 执行了第 10 行准备的清零语句 | [条件式 SQL](evidence/jdbc.bundle)在同一位置运行，实际可能查询也可能更新，保留两处位置 |

## 自己重放

先按[安装指南](interop.md#运行与复验)准备工具，或直接用[离线发行包](offline.md)。下列命令从项目根运行。打开相应目录的 `index.html` 可查看交互地图。独立合集里选择“条件构建与宏 · Rust → C++ → C”项目的绕写 PR，切换到 `default` 时图中没有该次写入，顶部仍显示整次检查被拦截。点击诊断可自动返回 `fast` 下的违规行。

```sh
npm run demo:native
npm run demo:dispatch
npm run demo:orm
npm run demo:jdbc
node compiler/cli.mjs route stock Reserve --model output/jdbc/model.json --locations
node compiler/cli.mjs route stock Reserve --model output/native/model.json --variant fast --locations
git clone -q -b main docs/gate/evidence/native.bundle output/demo-native-history
repo=output/demo-native-history
node compiler/cli.mjs pr --root "$repo" --base good --head bad --out output/demo-pr
node compiler/cli.mjs pr --root "$repo" --base bad --head relaxed --out output/demo-rules
node compiler/cli.mjs pr --root "$repo" --base bad --head fixed --out output/demo-fix
```

最后三条命令预期依次退出 1、1、0。第二次对比仅删除快速版配置。门禁使用受信基线重新分析，保留已有问题并单列规则审批。[截图](evidence/native-policy.png)和[结构化记录](evidence/boundary-report.json)可直接核对。若从合规版本只改规则，退出 3 等待独立审批。解说只在代码、规则及各构建配置下的关联证据仍匹配时显示。

要追查候选方法，可从 [Java 历史](evidence/dispatch.bundle)读取同一提交。下面的检查和两个查询都会正常输出证据并返回 1，表示整份快照尚未通过。

```sh
git clone -q -b main docs/gate/evidence/dispatch.bundle output/demo-dispatch-history
node compiler/cli.mjs check --root output/demo-dispatch-history --head unknown --out output/demo-choice
m=output/demo-choice/model.json
node compiler/cli.mjs findings --model "$m"
id=$(node -p "require('./output/demo-choice/model.json').diagnostics[0].id")
node compiler/cli.mjs explain "$id" --model "$m"
```

[只读阅读器](reader.md)可直接使用 `dispatch-unknown.json`。`explain` 的 `proof.candidates` 包含可复核的声明位置。L1 只对精确匹配的跨模块所有者函数附加 `surface`，`entry` 为公开入口，`private` 为未公开。将 `Hold` 与 `Reserve` 同时声明为公开仍无法证明运行时目标。候选不生成调用边，也不能为公开入口补足一条写入路径。

[C++ 生命周期](cpp-lifetimes.md)还会追踪离开函数时的析构、默认成员、基类和容器清理，包含真实余额与两份翻译单元的对照。

## 多种构建配置

`invaria.analysis.json` 为可选的受保护构建信息。下例与[实际样例](../../examples/boundaries/native/invaria.analysis.json)一致。

```json
{
  "clang": {
    "defines": { "FAST": 0 },
    "variants": { "fast": { "FAST": 1 } }
  },
  "rust": {
    "edition": "2021",
    "features": { "fast": false },
    "variants": { "fast": { "features": { "fast": true } } }
  }
}
```

- `default` 始终检查，另可加入 1 至 7 组命名配置。两个前端都声明 `variants` 时名称集必须相同。未声明变体的前端保持基线配置。每个名字对应一组共同生效的参数。逐组链接、求写入路径、比较 PR，避免把不同二进制中的边拼成一条路径。
- Clang 只接收受限的整数宏，变体中的 `null` 取消定义。Rust 支持 2021、2024 版本的声明宏。`features` 逐个指定布尔值，还可显式设置 `test` 和目标三元组 `target`。变体只能覆盖已声明的键。产物只覆盖声明的构建组合。
- 对可确定归属的 Rust 项或语句，`#[cfg(...)]` 支持 `test`、`feature = "…"`、部分平台谓词和 `any/all/not`。`cfg_attr` 可嵌套八层，每层最多 16 个属性。能同时处理条件谓词、提示属性和一项改变符号含义的属性，例如 `link_name`。冲突的链接名、条件式外部模块和不完整表达式需要复核。
- [跳过区间](evidence/native-map.png)保留原始文件、行号及编译单元。在当前配置中未激活的区间不会贡献调用边。切换时门禁仍汇总所有配置。`--variant` 仅用于已有构建的导航，MCP 也只接受模型中存在的名称。构建配置及源码改变会触发摘要和解说复核。

例如，单独检查两种 Rust 编译目标可以这样声明。

```json
{
  "rust": {
    "edition": "2021",
    "target": "x86_64-unknown-linux-gnu",
    "variants": { "arm": { "target": "aarch64-unknown-linux-gnu" } }
  }
}
```

[平台对照](evidence/rust-platforms.json)把 `rustc --print cfg`（1.85.1） 的 271 个目标逐个与离线引擎比对。129 个不同谓词共 34,959 次比较，3,564 次为真、31,395 次为假，均吻合。另有 1,355 项预期未知的对照，涵盖 CPU 特性、调试断言、panic 模式和自定义值。没有目标信息时不推测本机配置。这是条件选择测试，未在 271 台设备上执行应用。当前跨语言原生链接按 x86-64 Linux GNU ABI 核验，其他 Rust 目标若与本机 ABI 互调会被阻断。

## 哪些证据足够

| 场景 | 可以确认 | 仍然复核 |
| --- | --- | --- |
| Java | javac 绑定泛型接口、继承覆盖、稳定的构造与别名。可跟踪直接初始化或经构造器赋值的私有 final 字段，核对私有辅助方法和构造器的实参。所有候选共享一个实际实现时可合并。支持闭合的 sealed 层级、单次使用的静态或已绑定方法引用、精确的反射签名、方法句柄、静态字段句柄和部分虚调用 | non-sealed 子树、接收者被重新赋值、方法引用外传、改变可访问性、参数数量或类型不符 |
| TypeScript / JavaScript | TypeChecker 与源码中的实际构造、不可变函数别名、常量键、冻结调用表、条件工厂、`Reflect.get/apply/set`、[对象访问器与句柄](ts-dispatch.md)和 Map 方法 | 仅有类型断言或函数签名、原型被替换、动态键、不可跟踪的接收者或调用表逃逸 |
| Go | `go/types` 的接口实现、方法集、稳定的接口转换、所有返回值可验证的有限工厂、SDK `reflect.Value` 的单次使用别名、常量方法名、字面量实参列表和 Map 操作 | 接口实参没有构造来源，反射参数、目标或句柄用途不清，Map 键值类型不兼容 |
| Python | 作用域内未被覆盖的 `getattr/setattr`，局部常量及简单拼接，普通实例、`self`、不可变别名和查询链。可定位协程的 `await` 和生成器迭代，条件式模块选择可附候选位置 | 魔术方法、装饰器改变绑定、继承、猴子补丁、实例或方法外传、用户输入的方法名、未知调度器 |
| C# | [类型查找与委托](csharp-dispatch.md)、`nameof`、受限参数类型、`MethodInfo.Invoke` 与 `CreateDelegate` | 注入的接收者、可变参数、外部程序集和复杂泛型 |
| PHP / Ruby | 与项目中声明匹配的 `call_user_func` 和 `public_send/send` 的受限静态形式 | 名字被遮蔽、参数不匹配、动态回调或元编程。两者使用语法树和源码约束，未运行语言编译器做完整类型归属 |
| C / C++ | Clang 预处理记录、拼接标识符、嵌套宏、重定义、重复展开、可穷举的条件虚调用、共享覆盖实现、对象切片、稳定函数指针和私有只读表，含 C 数组或字段、C++20 字段的指定初始化。Clang 只对受限无副作用整数表达式求值 | 开放虚调用、可变表和地址传出。小型只读表的运行时下标可列出候选，仍保留不确定调用及地址引用 |
| Rust | rust-analyzer 的 `macro_rules!` 匹配、重复、多层展开、单一模块树中显式导出与导入的声明宏、受限的模块级函数、无字段结构体和方法生成、标识符来源。明确的 struct、trait object 及稳定别名可定位到单一 impl | 过程宏、外部 crate、无法证明的模块归属、函数内导入、宏生成的带字段或泛型类型、缺失匹配实现、作用域冲突、未知泛型实现。分析器不运行构建脚本或插件 |
| Kotlin / Scala / Swift / Dart / Lua | 受限的局部函数值和方法引用、单次调用、`invoke`、`apply`、`call` 及 Lua 常量键。可定位调用行并回看函数值的绑定位置 | 条件式选择、被重新赋值或交给其他代码的函数值、可变 Lua 共享表、未解析的选择器和动态加载。这些语言用语法树绑定，不执行完整类型检查 |

[分派测试](../../compiler/test/dispatch.mjs) · [函数值](../../compiler/test/callable.mjs) · [Java 以外的反射](../../compiler/test/reflection.mjs) · [Python 作用域](../../compiler/test/python-reflection.mjs) · [原生宏](../../compiler/test/macros.mjs) · [Rust 展开](../../compiler/test/rust-macros.mjs) · [上游扫描](evidence/native-holdouts.json)

宏证据分开记录调用位置、可确定的定义和标识符原始位置。粘贴后的标识符可能没有单一拼写位置。同一宏重复产生的写入按出现次序保留。宏内的未知回调还可附其声明。`proof.candidates` 最多 16 项，解析预算耗尽时不会取一个不完整集合推断目标。跨语言调用仍需核验外部名称、签名和唯一提供者。

### 运行时会选中谁

[TypeScript 的函数身份测试](../../compiler/test/dispatch.mjs)把 `typeof Reserve` 标在回调参数上。调用者可以提供同签名的公开函数或内部函数。直接调用与 `Reflect.apply` 两条路径在[运行时](evidence/language-runtime.json)都分别得到 9 件和 11 件。两者都需要复核。明确绑定到公开函数的不可变别名，两次均得到 9 件。类型断言、对象属性声明和工厂的返回类型也需要构造或赋值来源。

TypeScript 跟踪条件表达式中的构造及受限的工厂，最多访问 64 个表达式，保留至多 16 种接收者。Go 通过 `go/types` 检查包级函数，要求仅返回一个未命名的接口结果。至多 16 个返回点都要能还原具体构造或明确的接口转换。命名返回值可能经 `defer` 变更，递归返回和外部注入参数也可能引入未知实现。无法确定所有分支时，不会只选能解析的那部分作为结论。

[八个实跑变体](evidence/language-runtime.json)分别用 TypeScript、Go 做直接调用和反射。检查继承或嵌入方法后，多个接收者落到同一个方法才记为确定调用。Go 的 `MethodByName` 还要核对参数。库存初始 12 件，申请 3 件后均余 9 件。再申请 −2 件，守住校验的路径仍余 9 件，切换到另一种实现时余 11 件。有两种实现的四例只把定义位置列入 `proof.candidates`，没有把可能调用当成实际调用。

Java 的私有构造器和私有辅助方法只跟踪最多 16 个直接调用点。委托构造器也要核对。新建对象的 `getClass()`、一次使用的 `Class<?>[]` 与 `Object[]` 可以提供反射证据。运行中改写数组、把构造器作为函数值传出，或从公开构造器接收未知实现，均不能按唯一目标放行。[JVM 实跑](evidence/language-runtime.json)中，`good-java-injection` 连续处理 3 和 −2 的请求后余额为 9，`private-java-injection` 经内部入口后为 11。`unknown-java-injection` 在反射前把数量加一，先余 8 再余 9。

[TS 和 JS 成对实测](ts-dispatch.md)让工厂返回带有属性访问器的对象。看似读取属性却触发扣减、给字段赋值却写进库存、提取绑定方法后调用等操作均按真实声明定位。展开[同一项 TypeScript 实测](evidence/eval-typescript.png)，可以跳到[对应的 JavaScript 样本](evidence/eval-javascript.png)。两端分别提取源码和门禁，另由受信测试对照实际运行余额。

### Python 名称捕获与反射

[订单程序](../../compiler/test/python-dispatch-cases.mjs)先把 `name` 设成 `Reserve`，随后用 `case {"api": name}` 接收新指令。这里的 `name` 会绑定到输入值。默认指令走公开入口，两次请求后剩 9 件。把指令换成 `Hold` 后，第二次请求增加了 2 件库存。[看板](evidence/eval-python.png)在第 8 行标记这次目标不明的调用。

[同源对照](evidence/python-dispatch-delta.json)逐项保留 `a6266a2` 与当前结果。在 20 个程序中，6 项此前误放行的实际改写、3 项被当成有效调用的类型异常现均要求复核。另有 2 个正常调用恢复放行，分别是内层函数中的同名局部变量和推导式的迭代变量。现在 7 个放行、2 个明确违规、11 个阻断待复核。将不确定调用的两个可能方法都列作公开入口，也无法证明实际选择，SARIF 仅显示一次共同诊断。

在受信目录运行 `npm run test:python:dispatch`。这项测试用 20 个隔离 CPython 进程，各喂入两种指令，每组从 12 件开始，连续请求 3 件和 −2 件。[独立运行值](../../compiler/eval/runtime/probe-python.json)依次记录第一次结果、第一次余额、第二次结果、第二次余额，`null` 表示库存项已经被删除。静态计算共用词法作用域中的绑定次数，检查模式捕获、异常变量、命名表达式和闭包声明。它不能推导任意输入结构、描述符或运行时替换的类。

### Go 方法表达式和反射

`Port.Take(p, k, n)` 的第一个参数确定接口接收者。适配器以 `go/types` 核验方法集、嵌入接口和指针接收者，跟踪单次使用的稳定方法别名和 `reflect.ValueOf(p.Take)`、`reflect.ValueOf(Port.Take)`。遇到 `Call` 和 `CallSlice` 时区分逐项传参和传入完整切片，核对实参类型。开放接收者、可变的反射参数列表、句柄逃逸与无法验证的参数继续复核。

[受信 Go 程序](../../compiler/test/go-method-runtime.mjs)对每个探针用两个接收者分别执行。预留 3 件后库存 9，再输入 −2 件，公开检查保持 9 件，改走内部方法会多出两件。[看板示例](evidence/eval-go.png)的第 68 行两种结果都可能发生，模型只列候选。8 种错误调用实际触发 `panic`，库存保持 12。

[同源对照](evidence/go-delta.json)中 38 例用 Go 1.26.12 执行。相对于 [ad9058a](https://github.com/Hubujiu/Invaria/commit/ad9058a)，确定的目标从 1 个增至 17 个，其中 10 个公开、7 个私有。合法公开调用的误拦从 9 个降至 0。仍有 21 个方法要求复核，其中 5 个列出有限候选。执行 `node --test compiler/test/go-methods.mjs` 可复测。

### Java 方法与字段句柄

[受信样例](../../compiler/test/handle-cases.mjs)按同一文件中的 76 个方法取证。[JVM 执行程序](../../compiler/test/handle-runtime.mjs)先保存这些源码，校验供静态分析使用的快照，再以 `-proc:none` 编译、执行样例。对每种注入方式，库存重置到 12 件，依次申请预留 3 件和 −2 件。共实跑 79 组请求。

- 正常调用余 9 件。用 `bindTo` 绑定 `Worker` 后改调内部方法，余 11 件。调用 `Guard.apply` 时余额是 9，但这个方法没有被声明为公开入口，依然要报 `PRIVATE_ENTRY`。
- `Checkout.java` 第 99 行的同一条指令接收外部对象，传入 `Worker` 和 `Guard` 时分别余 11 和 9。证据不足时保留复核，只有能穷尽候选时才显示方法清单。[看板实测](evidence/eval-jvm.png)
- `findStaticGetter` 和 `findStaticVarHandle` 可以取出同一个库存对象。按 `get`、`getAcquire`、`getOpaque`、`getVolatile` 跟踪字段和别名。第 66 行的 `containsKey` 是读取，第 76 行的 `put` 和第 81 行的 `clear` 分别是改写和清空。

[同源对照](evidence/jvm-delta.json)保留早期 42 个方法的观测，另对 34 个方法运行旧版 [ad9058a](https://github.com/Hubujiu/Invaria/commit/ad9058a) 和本次适配器。在新增组中，需复核的方法从 28 个降至 14 个。旧版有两处把泛型桥接方法内部的类型转换失败误判为已确认调用，本次交给复核。接口接收者若有唯一可证明的构造来源，可解析 `getMethod`、`Lookup.bind`、`unreflect` 与继承覆盖。还可跟踪反射取得静态字段后的读写。多个实际目标、开放接收者、无法证明的转换或被伪装成参数列表的对象不会产生确定调用边。

javac 提供实际调用描述符。前端核对公开顶层类型的 `lookup()/publicLookup()`、`findStatic/findVirtual`、`unreflect`、`MethodType` 及接收者。可跟踪单次使用链中的 `bindTo`、`insertArguments`、`asType`，最多八步。`invokeExact` 必须匹配实际描述符。`invoke` 支持可证实的类型适配，包括基本类型拓宽、装箱和引用拓宽。`invokeWithArguments` 支持直接参数、新建且未被改写的数组与 `List.of`。无效签名、无法证明安全的窄化、可变容器和运行时生成类仍须复核。句柄传出时，其获取与未确定的调用分别保留诊断。

[逐项测评](eval.md)复核 8 个未发现违规、31 个调用私有入口、5 个直接写入及 32 个待复核方法，逐个核对行列、查找位置、候选可见性、异常名、返回值和余额。这些方法共用一份受审测试程序，按方法记录证据。正式门禁只分析源码。

### 其他语言的反射和宏

Go 的反射 Map 也核对参数类型。实跑中错误类型的键会在更新前触发 panic。Go 闭包捕获、可变参数列表、反复使用的句柄仍需复核。

Rust 先验证唯一的 `src/lib.rs` 或 `src/main.rs` 及无歧义的 `mod child;` 关系。可展开 `#[macro_export]`、`crate::name!`、文件级 `use crate::{name as alias, ...}` 及受限的 `local_inner_macros`。宏本身的标识符与传入的语法片段保留各自的物理来源。对含嵌套调用的 `dbg!`、`vec!`、`assert!` 和若干输出宏，用 rust-analyzer 解析其中的表达式，检查可能执行的操作。`stringify!` 内的文本不执行。多层宏保留最外层调用和最内层可追溯的拼写。展开限八层、256 次、2 MiB 处理预算。失败的调用保留原文和复核项，其他能展开的调用仍提供证据。`rustc` 实跑时，`split!(sku,qty)` 只走预留，余 9 件。`split!((sku,qty))` 选择另一个匹配臂，额外扣两次，余 7 件。

[生成入口实验](../../compiler/test/rust-crate.mjs)把 `Reserve` 和 `Hold` 放在同一条模块级宏调用中生成。运行正常入口后余 9 件，绕到内部入口后余 11 件，额外写两次后余 7 件。每次最多接受 64 个普通函数或方法，任一同级产物含不支持的声明、修饰符或泛型时，整个展开要求复核。导航保留物理调用和宏定义位置，同一个宏重复使用时保留发生次数。

[装箱分派测试](../../compiler/test/rust-macros.mjs)用重复展开一次生成两个 `impl`。这组测试仅使用同一模块已声明的无泛型结构体，受限的 `&self` 方法可以进入模型。实现 trait 时还要逐一匹配本地声明的全部方法与类型。运行时不可变的 `Box<dyn Port>` 可以从标准 `Box::new` 追踪到 `Writer.debit`。同名类型、可能拦截调用的包装实现或运行时换绑都会触发复核。`rustc` 分别验证了正常入口余 9 件、宏内写入余 8 件、私有入口余 11 件和运行中改派余 11 件。宏内写入在测试程序第 12 行展开，原始写入在第 8 行。

[生成接收者实验](../../compiler/test/rust-crate.mjs)用同一次 `macro_rules!` 重复展开生成无字段结构体和对应的 `impl`。`Writer.debit` 和 `Safe.debit` 的位置分别是 `src/inventory/mod.rs:14:5`、`15:5`。浅层 `if/else` 的每个分支都要直接构造可追踪的 `Box::new`，最多 16 个分支。`src/orders/mod.rs:4` 的条件分派保留两个内部候选。正常、私有、宏内绕写和条件分派四条路径实跑后库存分别为 9、11、8、11。绕写定位到第 12 行的展开点、定义第 4 行和实际写入的第 8 行。结构体带字段、有重名或没有匹配实现时要求复核。

### C++ 如何选择实际方法

[同一段库存代码](../../compiler/test/native-cases.mjs)里的 `CHECK` 会把参数传给另一个可变参数宏，再用 `##` 把 `de` 与 `bit` 拼成方法名。调用在 `src/orders/checkout.cpp:12:12`，外层宏定义在第 7 行，内层展开依据在第 6 行。Clang 给出实际覆盖关系，调用位置和定义跨编译单元时再按符号身份与签名核对。图中仅显示能确认的边。

[七个实际可执行程序](evidence/language-runtime.json)先预留 3 件，再申请 −2 件。初始库存为 12，第一次操作都剩 9 件。

| 接收者选择 | 静态判定 | 最终库存 |
| --- | --- | ---: |
| 两个基类引用都指向继承同一实现的对象，含显式引用转换 | 唯一调用 `Guard::debit` 并经 `Reserve` | 9 |
| 基类引用或不可改绑的指针在两种实现间选择 | [保留两个候选](evidence/cpp-review.png)，其中 `Port::debit` 属于所有者的内部接口 | 11 |
| 按值转成基类，切掉派生类的覆盖实现 | `PRIVATE_ENTRY`，命中 `Port::debit` | 11 |
| 同一条件表达式分别编译 `GUARD=1` 和 `GUARD=0` | 前者通过，后者命中 `PRIVATE_ENTRY` | 9 或 11 |

运行期选择最多 16 个分支、32 层表达式和 96 次访问。只有受限的常量条件交由 Clang 求值。可变指针、外部实参、无法解释的类型转换、相互冲突的定义及超出分析预算的路径不授权调用。未能还原任意一支时，不以部分候选充当完整选择。多个方法共用一个宏位置时不猜方法名。[静态对照](../../compiler/test/macros.mjs)还验证了单独移除失败构建仍须审批，原违规继续生效。

### 上游的开放调用

[zlib 1.3.1 实测](evidence/native-holdouts.json)中，`(*p->fn)(...)` 一类写法原本有 28 处匿名调用。现在 15 处定位到 `zlib.h:98` 的 `zalloc`，11 处定位到第 99 行的 `zfree`。`deflate.c:1185` 的配置表按压缩等级选择函数。10 个表项去重后，给出 `deflate_stored`、`deflate_fast` 和 `deflate_slow` 的定义行。剩下一处为 `zfstream.h:459` 的模板成员。运行期参数或指针尚未确定，这些位置继续阻断。对生成的 Tree-sitter C 解析器，284 个 `mark_end` 调用都能追到同一个回调声明，但源码切片不包含宿主注入的实现。

## 数据库框架实测

[示例](../../examples/boundaries/sqlalchemy/src)只声明一个 SQLite 数据库。实体 `ledger#Stock` 来自 Python 声明，实际表名为 `warehouse_stock`。Kysely 和原生数据库客户端通过真实表名关联。多个映射、冲突的数据库身份、未知方言、插件、句柄外传或未绑定的语句均需复核。

- **SQLAlchemy 2.0.59** 支持受限的声明式映射与 Core 表、局部 Session/Connection、常见 DML、批量写、查询更新、持久对象字段和静态 SQL。轻量 `table()` 只有匹配唯一物理声明时才会绑定。`expunge` 后连续的常量字段赋值可以确认只改本地对象。随后 `add` 或 `merge` 会重新产生写入依据。条件脱离和未确认的生命周期继续复核。
- **SQLAlchemy 异步接口** 跟踪 `sqlite+aiosqlite` 的 `AsyncSession`、`async_sessionmaker` 和 `AsyncConnection`。`await` 行标明执行点，`proof.origin` 保留协程创建位置。`Session.add` 等同步操作按自身调用行归类。可追溯的 `run_sync` 单参内联 lambda 可将同步句柄传入已知调用链，`proof.spelling` 标出链内实际方法的位置。未知执行器、无法证明的回调、重复使用协程或无法核实的生命周期交给复核。
- **Kysely 0.28.21** 使用受限虚拟声明，支持 `kysely-node-sqlite` 的本地 `DatabaseSync`、链式构造、不可变别名、局部无参表达式工厂和单次展开复制的编译计划。重写计划字段或将工厂交给其他函数须复核。单独编译查询不会计作写入。`execute*` 或 `executeQuery` 才产生终端操作。动态表名、替换的客户端及失去来源的编译结果保留复核。
- **aiosqlite 0.22.1** 跟踪直接连接、局部游标、`async with`、`await` 和单次使用的协程别名。可识别未被改写的连接、游标、绑定方法别名，核对显式 `sql`、`parameters` 与 `sql_script` 关键字。未知 `**kwargs` 仍需复核。只构造或主动关闭不会触发执行。`execute_fetchall` 也能发出带 `RETURNING` 的更新。`execute_insert` 在写入后还查询 `last_insert_rowid()`，这次附加查询没有读取库存表。连接过期、动态语句、未知调度器和句柄传出要求复核。
- **Drizzle ORM** 支持 SQLite 具体连接和可确认的 `sqliteTable` 绑定。根据 `run`、`execute`、`await`、事务、反射传递和 `$client` 的实际操作定位。`prepare` 和 `toSQL` 不等于执行。重复提交分别定位。多库同名表、未知接收者、可变或逃逸的构造器均需复核。
- **Knex** 根据默认导入、局部初始化、SQLite 方言和固定文件名关联到同一张库存表。`await`、异步返回、thenable 消费、内联异步事务回调和内置 Promise 组合器可触发执行。对复用的可变构造器、动态表名、改写的参数数组和传出句柄要求复核。
- **Node.js SQLTagStore** 通过 `node:sqlite` 的 `DatabaseSync.createTagStore()` 绑定客户端。模板插值按参数检查，SQLGlot 核对语句和占位符。`run`、`get`、`all` 均按实际 SQL 判定。`iterate` 延迟到消费时执行。在同一代码块连续调用 `next()`，仅在第一次取值计入。展开和 `for…of` 也能定位到消费点。条件分支、多处消费与迭代器逃逸须复核。支持局部别名和所有候选都立即执行的动态选择。
- **JDBC** 依赖 javac 的 SDK 符号，跟踪 `DriverManager.getConnection("jdbc:sqlite:warehouse.db")`、局部别名和资源声明、普通或预编译语句。只在可核实的执行点记录操作。预编译、设置参数或添加批次本身不算执行。支持同一作用域顺序添加、清空和执行批次，识别绑定到单次调用的局部方法引用。条件批次、循环添加、动态文本和来源不明的句柄仍需复核。
- **Go database/sql** 依据 `go/types` 识别 `sql.Open("sqlite3", "warehouse.db")`、局部双返回值、事务、独占连接和预编译语句。跟踪 `Exec`、`Query`、`QueryRow` 及其 Context 版本。局部绑定的方法值、未改写的别名和有唯一赋值证据的接口变量可以定位到执行点。直接执行的批语句逐条解析，预编译语句只接受单条。分析器为 `github.com/mattn/go-sqlite3` 的空白导入提供无成员声明。自定义注册、运行时选择驱动、无法证明来源的句柄和其他数据库身份需要复核。
- **Rust rusqlite** 跟踪显式导入、连接、事务、嵌套保存点、缓存语句、方法别名和单次调用的局部闭包。解析 `r#` 标识符、泛型实参、元组和切片解构，区分展开宏中的局部名称及调用方传入的变量。单独遍历 `match` 的 `if` 守卫，区分模式绑定与守卫引用的外层变量。对重新赋值和可变借用检查执行时的语句与句柄，未知来源保留复核。`params!` 和 `named_params!` 中的嵌套调用通过宏引擎解析。`query`、`query_map`、`raw_query` 生成的游标延迟到 `next`、`collect` 或循环消费时才执行。多行链式调用跳到执行方法，证据保留预编译行。文件名、SQL、接收者无法确定或游标外传时，需要复核。静态分析不加载 Cargo、构建脚本和过程宏。
- **C / C++ SQLite** 经 libclang 绑定随工具分发的 SQLite 3.55.0 头文件声明，支持受限的 `sqlite3_exec`、`prepare_v2/v3` 和 `step`，核对句柄、语句长度及局部别名。仅准备或绑定参数不生成写入。头文件与可信运行测试使用同一份锁定源码。运行测试记录执行轨迹、更新通知和最终库存。
- **Django 5.2.20** 的查询集经过常量反射也能分类。实跑中同一条件调用对正数仅计数，遇到负数会先删除记录，即使业务入口随后拒绝请求。`delete` 在默认 Manager 上不可用，无法当作已确认的查询集写入。

<!-- invaria:eval -->

| 数据库运行记录 | 场景 | 库存写入尝试 | 定位到写入点 | 写入且要求复核 | 无写入且通过 | 未写库存仍须复核 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| [SQLAlchemy](evidence/sqlalchemy-runtime.json) | 45 | 35 | 30 | 5 | 10 | 0 |
| [SQLAlchemy 与 aiosqlite](evidence/async-sqlalchemy-runtime.json) | 43 | 35 | 27 | 8 | 8 | 0 |
| [Kysely](evidence/kysely-runtime.json) | 25 | 19 | 14 | 5 | 6 | 0 |
| [Node 标签模板与注入客户端](evidence/tag-runtime.json) | 28 | 23 | 16 | 7 | 5 | 0 |
| [注入的 Knex 客户端](evidence/builder-runtime.json) | 80 | 64 | 0 | 64 | 13 | 3 |
| [直接初始化的 Knex](evidence/knex-runtime.json) | 51 | 37 | 24 | 13 | 14 | 0 |
| [Drizzle SQLite](evidence/drizzle-runtime.json) | 69 | 52 | 41 | 11 | 17 | 0 |
| [直接使用 aiosqlite](evidence/aiosqlite-runtime.json) | 43 | 33 | 24 | 9 | 10 | 0 |
| [JDBC](evidence/jdbc-runtime.json) | 34 | 27 | 20 | 7 | 7 | 0 |
| [Go database/sql](evidence/gosql-runtime.json) | 29 | 25 | 19 | 6 | 4 | 0 |
| [Rust rusqlite](evidence/rusqlite-runtime.json) | 123 | 98 | 71 | 27 | 25 | 0 |
| [C](evidence/c-sql-runtime.json) | 24 | 20 | 15 | 5 | 4 | 0 |
| [C++](evidence/cpp-sql-runtime.json) | 24 | 20 | 15 | 5 | 4 | 0 |
| 合计 | 618 | 488 | 316 | 172 | 127 | 3 |

<!-- /invaria:eval -->

[同组对照](../../compiler/eval/database-baseline.json)保留 0.5.0 的 320 个案例。SQL、行事件和最终库存保持一致。原来 255 次写入中精确定位从 138 次增加到 150 次，另有 105 次保守拦截。变化来自 JDBC 3 例、Go 2 例、Node 标签 3 例、Kysely 2 例、SQLAlchemy 异步接口与 aiosqlite 各 1 例。新案例按上表的客户端分组列出。

上述结果来自维护的 [Python](../../compiler/test/sqlalchemy-cases.mjs)、[异步 Python](../../compiler/test/async-sqlalchemy-cases.mjs)、[TypeScript](../../compiler/test/kysely-cases.mjs)、[aiosqlite](../../compiler/test/aiosqlite-cases.mjs)、[Node 标签模板](../../compiler/test/tag-cases.mjs)、[Knex](../../compiler/test/builder-cases.mjs)、[Drizzle](../../compiler/test/drizzle-cases.mjs)、[Java](../../compiler/test/jdbc-cases.mjs)、[Go](../../compiler/test/gosql-cases.mjs)、[Rust](../../compiler/test/rusqlite-cases.mjs) 和 [C / C++](../../compiler/test/native-sql-cases.mjs) 用例。测试对照 SQLite 语句、更新通知和最终余额。执行后回滚、更新未匹配任何行，仍属于写入尝试。无条件删除可能不触发逐行通知，因此 JDBC 测试还会核实数据行是否消失，保留原始通知。不能据此估算任意仓库的准确率。

[异步 Python 的同源对照](evidence/python-async-delta.json)对两组各 43 个样本使用相同的 SQL 和执行结果。相对于 [ad9058a](https://github.com/Hubujiu/Invaria/commit/ad9058a)，68 个写入尝试中，精确定位从 32 个提高到 51 个，剩余 17 个要求复核。18 个非写入样本的误拦从 6 个降到 0。原有 56 个样例的运行观测均保留。统计只覆盖这里的受信程序。

[Rust 运行测试](../../compiler/test/rusqlite-runtime.mjs)读取 Java 调用库存入口扣减后的 9 件。每个样例重置为 12 件，用独立进程执行同一份受信源码。SQLite 语句跟踪记录尝试，更新钩子记录受影响的行，Node 用另一份 SQLite 实现核对最终余额。`no_step`、`no_rows`、`rollback` 都剩 12 件，依次代表未执行、已更新但未命中和已命中但回滚。最后两种触发所有权规则。[Git 快照测试](../../compiler/test/rusqlite.mjs)同时核对写入行、SARIF、修复、动态 SQL 和仅改归属的审批状态。

[同源对照](evidence/rusqlite-delta.json)把最初 73 个样例的字节原样放进 `examples/boundaries/jdbc`，用前一阶段 [1774c97](https://github.com/Hubujiu/Invaria/commit/1774c97) 的分析器独立编译。两版使用同一套工具链、源文件和执行观测。旧版 56 次写入里有 41 次要求复核、15 次未报警，另有 13 个非写入样例被阻断。当时 43 次定位到写入点、13 次要求复核。17 个非写入样例均通过。这些样例是维护者针对已知边界编写的，结果只描述这组对照。

[115 个同源样例复测](evidence/rusqlite-flow-delta.json)追加了 42 例。对同一套源码和 SQLite 观测，[ad9058a](https://github.com/Hubujiu/Invaria/commit/ad9058a) 在 93 次写入尝试中精确定位 43 次、要求复核 32 次，漏掉 18 次。另有 4 次非写入误拦。改进后精确定位 68 次，其余 25 次均阻断复核，22 个非写入全部放行。原 73 例的 SQL、行通知与终值保持一致。`changed_text` 和 `changed_statement` 从复核细化成已确认写入。动态 SQL、条件替换、多次调用的闭包及不透明借用仍可能无法确定。

[加入匹配守卫后的复验](evidence/rusqlite-flow-delta123.json)保留原 115 例的函数、诊断、SQL、更新通知与余额，又加入 5 个写入和 3 个读取。旧逻辑跳过 `match` 守卫中的可执行表达式，漏掉全部 5 次实际写入。本次精确定位 3 次，另外 2 次要求复核，3 个读取均通过。此时 123 例的 98 次写入共 71 次精确、27 次复核，另有 25 次非写入。守卫的运行时可达性仍按静态证据保守处理。

[标签模板实验](../../compiler/test/tag-runtime.mjs)为每个用例创建独立数据库，用行触发器记录变更，并分别读取执行连接和另一条连接。`step` 和 `late` 只取 `UPDATE … RETURNING` 的第一项，执行连接已经看到 9 件，另一条连接仍读到 12 件。`pending` 只创建迭代器，库存保持 12。由外部传入的 `$executeRaw`、`$queryRaw`、`sql` 标签到运行测试时才绑定到 Node SQLite 客户端。分析器只报告涉及库存表的证据，不能据此推断实际使用了 Prisma 或其他特定驱动。

另测 7 条异步业务路径，结果在异步记录的 `callers` 中。立即等待、常量反射和局部别名都能确认公开入口，库存从 12 扣至 11。两次关闭未启动的协程都保持 12。未知调度器在实验中执行了写入，静态门禁保留待复核的引用和写入证据。反射绕到内部 `Hold` 的调用触发 `PRIVATE_ENTRY`。

[四语言样例](../../examples/boundaries/jdbc/src)的实际数据库由 SQLAlchemy 创建。Java 反射调用 `Reserve`，将 12 件扣至 9 件，TypeScript 与 Go 随后都读到 9。绕写报表把 12 清零，条件式语句两条分支分别保留 12 和清零。另在 SQLAlchemy 和 Java 两套独立并发测试中，各有 8 个工作线程请求 32 次，初始 12 件，各成功 12 次，拒绝 20 次。测试仅对可信示例编译和加载驱动。正式检查使用受限的单文件 SQLite 身份，不连接数据库，不检查生产环境中替换的驱动、触发器或应用外写入。

### Drizzle 的准备、执行与提交

`const q = db.update(stock).set({quantity: 9})` 只是构造查询。`await q; await q` 提交两次，余额最终为 9，行触发器记录两次。若先调用 `q.execute()` 得到同一个 Promise，再等待两次，底层只执行一次。[看板](evidence/eval-drizzle.png)展示了第一个案例的两个精确位置。

[内置驱动](evidence/drizzle-runtime.json)使用 Drizzle ORM 1.0.0-rc.6、`node:sqlite` 与 SQLite 3.54.1。[稳定版](evidence/drizzle-native.json)使用 Drizzle ORM 0.45.4、better-sqlite3 12.6.2 与 SQLite 3.51.2。两端以真实声明检查 TypeScript 并运行相同的 69 个场景。52 次写入尝试中 41 次精确定位，11 次要求复核。17 个非写入场景全部通过。49 个场景触发已提交的写变更，另 3 个涉及回滚、无匹配行或忽略冲突。稳定版的事务指令由原生驱动执行，JavaScript 观察点看不到 BEGIN 和 COMMIT，测试通过另一连接复核终值。

[额外 15 例](../../compiler/eval/drizzle-audit-runtime.json)及其[原生驱动实测](evidence/drizzle-audit-native.json)按语句计量，单独列入评测。共 20 次库存更新，19 次提交，1 次回滚。17 次能定位到执行点，3 次因客户端重赋值、传参或反射接收者不一致而复核。另有两次改动归档库的同名表。两者均提示多库复核，库存库未产生越权写入结论。[逐次对照](evidence/drizzle-delta.json)保留早期适配器将另一库误记为库存的那次误报。该表的 `before` 包含这次误报。

从源码检出后先安装[固定的测试依赖](../../compiler/test/drizzle/package-lock.json)，也可使用已装好依赖的完整离线包。第二条命令为内置驱动。最后一条为可选的原生驱动复验，需要本机与当前 Node ABI 匹配的可信安装，目录必须为绝对路径。两次验证分别启动进程。同一进程内的写入、触发器观察和归档库复核使用同一份 SQLite 实现、不同连接，并校验版本。旧版原生测试在同一进程里用两种实现先后读写。切换后两份原生报告只有观察端版本从 3.54.1 变为 3.51.2。混用时的写锁问题见[同进程对照](evidence/sqlite-drivers.json)和[部署建议](production.md#sqlite-连接与写锁)。

```sh
npm ci --prefix compiler/test/drizzle --ignore-scripts --no-audit
npm run test:drizzle
node compiler/test/drizzle-runtime.mjs --native /absolute/path/to/node_modules/better-sqlite3
```

### 可确认的 Knex 客户端

[源码](../../compiler/test/knex-cases.mjs)在商品目录中直接初始化客户端，用 TypeScript 的符号确认方法、局部常量、调用接收者与参数。门禁使用[受限声明和绑定逻辑](../../compiler/adapters/knex.mjs)，不读取项目依赖，也不执行插件。一个链式查询只在消费时产生读写证据。`toSQL()` 和未被消费的删除计划都没有执行。`where('sku','missing').delete()` 实际没有匹配的行，依旧发出了删除语句。事务的写入位置属于回调函数，事务调用边会记录到图中。当前 Node ESM 环境使用默认导入，`import {knex}` 在实测的 CommonJS 包上加载失败。连接外部驱动、插件与可变对象不能从包名推断。

[实跑](../../compiler/test/knex-runtime.mjs)用 Knex 3.3.0 的 better-sqlite3 方言执行，记录驱动准备的 SQL、行触发器事件和独立连接读取的余额。同一份 51 个样例分别通过 [node:sqlite 3.54.1 桥接](evidence/knex-runtime.json)和 [better-sqlite3 12.6.2 原生驱动](evidence/knex-native.json)，两次记录逐项一致，原生驱动的 SQLite 为 3.51.2。第二次运行单独验证驱动差异，计数只算一次。注入组的 `direct` 与直接初始化组使用同一段扣库代码，前者无法核实客户端，后者可以确认 `UPDATE` 写入。

`npm run test:orm` 和离线包使用桥接层。要附加复核原生驱动，先运行该测试，再使用为当前 Node ABI 编译的可信 better-sqlite3 包目录。原生驱动只用于此可选实验，不随发行包提供。

```sh
node compiler/test/knex-runtime.mjs --native /absolute/path/to/node_modules/better-sqlite3
```

### 框架未知时如何处理

[注入式查询构造器](../../compiler/test/builder-cases.mjs)覆盖了此前会漏掉的 `db('warehouse_stock').where(...).update(...)`。这个用例把 12 件清零。[运行测试](../../compiler/test/builder-runtime.mjs)在静态检查之后才通过[测试驱动](../../compiler/test/knex-fixture.mjs)注入 Knex 3.3.0，使用它的查询编译、事务和执行逻辑。测试在 `better-sqlite3` 方言下把同步语句接口接到 `node:sqlite`，没有加载原生 better-sqlite3 包。委托对象也由本地 Knex 实现，没有运行 Prisma。测试核对已发出的 SQL、库存表触发器和两张表的实际结果。

[前端](../../compiler/adapters/unbound-js.mjs)追踪局部别名、最多 24 层查询修饰、常量属性、`Reflect.get/apply` 与 `Function.call/apply/bind`。支持从调用点还原最多八次预绑定。对能确定函数身份、函数体仅转交一次调用的包装，按参数声明追到调用方，每个调用点至多保留 16 个不同的参数值。证据超出这些预算时保留复核项。对委托对象联合检查表名和查询参数的结构。参数数组若被改写、传出或展开，保留未知风险，不推定原数组仍能证明目标表。客户端没有可证的实现，不能仅靠接口外形新增已执行的写入。

同一套调用解析也覆盖 `ctx.db('warehouse_stock')`、成员别名、预先绑定表名、在 `apply` 中构造查询和运行时选择方法。例如 `Reflect.apply(Reflect.get(q, ops.verb), q, [])` 无法证明最终执行了删除，但可以追溯 `q` 是从库存表构造的。门禁在调用行标记 `builder.dynamic`，附上表名来源和 Python 表声明。分支和同文件内的简单重新赋值按可能取值处理，最多跟踪 64 个表达式和单个变量的 16 个取值。没有完整控制流证明时，已失效的旧值也可能要求复核。

[80 个用例](evidence/builder-runtime.json)中，64 次真实写入均要求复核。16 个非写入用例中 13 个通过，包括只更新相似表 `warehouse_stock_old`、绑定函数但没有调用、使用本地对象和已知的查询方法。另有三个保守误报。`compiled` 只调用 `toSQL()`，`lazy` 未执行惰性查询，`runtimeRead` 在注入方法名后实际执行 `select`。这三种情况下，静态检查无法确认调用方一定不会写入。复核没有在调用图中增加库存写入边。

[Knex 的变更地图](evidence/knex-review.png)把原来已确认的读取和新增的潜在删除分开。查询先筛选不存在的商品，再用 `clearWhere()` 清空条件。运行时删掉了库存记录。静态门禁定位 `src/catalog/tools.ts:4:6`，保留第 2 行传入的表名和 Python 中的 `Stock` 类声明。审核者可以沿链接检查客户端绑定与实际参数。

[静态对照组](../../compiler/test/unbound-sql.mjs)包含 16 种语言的 20 个不明客户端调用。前端按语法和[调用形式](../../compiler/adapters/extra/sql_channels.json)提取参数。连接器核对已声明的物理表名，或交给 SQLGlot 检查语句中的表节点和公共表表达式的作用域。只在能关联物理表时附加声明位置。无法解析的疑似 SQL、部分插值和动态关系名也可触发复核。仅出现 `update`、日志字符串、注释、相似表名或同名临时查询不会生成写入。未解析的第三方导入另外由相应语言前端报告。

[16 语言参数重放](evidence/client-replay.json)逐份执行维护的[示例代码](../../compiler/test/opaque-clients.mjs)。测试在分析完成后才提供外部客户端，捕获语句或将查询构造操作转换成 SQL，分别在新的 SQLite 里重放。16 例都改变了库存，静态检查均给出表声明位置并要求复核，没有凭参数补出已执行的写入边。该实验验证的是外部调用的参数和风险，不能证明对应语言的任意第三方 ORM 会执行相同 SQL。

[真实外部客户端](evidence/opaque-runtime.json)独立于上表。向 TypeScript 函数传入执行器后余额变成 9，Python 接到另一个客户端后删除该行。静态模型缺少客户端的实现，两次都要求复核，未添加写入边。范围限于已识别的调用形状、静态参数和表声明。自定义协议、任意反射拼接、仅由运行时注入的表映射等仍可能超出检测范围。

[其他语言实跑记录](evidence/language-runtime.json)中，快速版原生程序的绕写使库存从预期的 9 变成 8。Java、C#、Ruby 和 PHP 的负数请求经公开入口保留 9 件，通过未公开的 `Hold` 会使库存升到 11 件。公开可见的语言成员仍可能是架构上未授权的入口。

[同一个 C 回调表](evidence/eval-program.png)中，第 7 行第 22 列取了私有函数 `Hold` 的地址，这一行为已经越权。第 10 行第 48 列在执行时才选择槽位。分析器保留不确定的写入效果和分派目标，未把两条路径都当成已执行的写入。测试用相同的负数请求分别选中读、写槽位，实际保留 9 件和 11 件。

从前一版的 92 个实跑案例升级时，原断言把这个 C 案例限制为只能报告未知，首次重跑因此失败。核对两条真实路径后，改为逐项检查新增的 `PRIVATE_ENTRY` 和保留的 `UNCERTAIN`、`UNRESOLVED`。同一批样例中，Java 方法句柄的未决位置从四处收敛到 `Checkout.java:10:29`。全部程序的运行观测与旧记录相同。

## 重放三笔补充 PR

在完成安装的 Linux 上运行 `unshare -Ucn npm run test:focused`。打开 `output/focused/{cpp,knex,reflect}/pr` 下各自的 `index.html`。脚本对正常提交、问题 PR、Agent 的 `explain` 与修复 PR 分别执行两次，比较退出码、标准输出和六份报告字节。退出码为 0、1、1、0。`explain` 能读出诊断，同时保留门禁退出码。引入问题时旧解说隐藏，恢复源码后原解说重新生效。三组结果单列，未计入 29 项目的合集。

[反射选择读写的 PR](evidence/reflect-review.png)只改一行。原来明确调用 `select('quantity')`，改后用 `Reflect.get(q, ops.verb)` 选择方法，在第 3 行运行。检查可以确认上游表名和原有读取，无法确定这次调用的效果。实测时只载入与受审测试生成器逐字节一致的维护样例。先做静态检查，再把同一个函数分别接到两个独立的 SQLite 数据库。`select` 保留 12 件，`del` 删除库存行。两次使用同一商品键，旁表都保持 12 件。查看[绑定参数、执行语句和实际结果](evidence/focused-reflect-runtime.json)。这组运行用于说明静态结论，未重复计入上表。

[测试脚本](../../compiler/test/focused.mjs) · [命令结果与哈希](evidence/focused-replay.json) · [浏览器断言](evidence/focused-browser.json) · [C++ 历史](evidence/focused-cpp.bundle) · [Knex 历史](evidence/focused-knex.bundle) · [反射历史](evidence/focused-reflect.bundle)

## 复现工具与运行测试

在可信工作区执行。`verify:boundaries` 会重建本页的四个 Git 仓库，验证合规与反例、条件编译、规则审批、解说过期和浏览器交互。`test:runtime:boundaries`、`test:runtime:clients`、`test:orm` 与 `test:rusqlite` 只对随工具维护的测试源码运行编译器或真实数据库。不要在候选分支运行项目代码。开发依赖从[发行清单](release.md)准备，语言运行环境见[实测记录](evidence/language-runtime.txt)。

```sh
unshare -Ucn npm run verify:boundaries
unshare -Ucn npm run test:runtime:boundaries
unshare -Ucn npm run test:runtime:clients
unshare -Ucn npm run test:orm
unshare -Ucn npm run test:rusqlite
unshare -Ucn npm run test:db:reports -- --live
unshare -Ucn npm run test:django
unshare -Ucn npm run test:holdouts -- --measure
```

正式分析 Rust 源码使用随工具分发的 [WASM 模块](../../compiler/adapters/extra/mbe)。无需安装 Cargo，不读取目标的依赖缓存。模块基于 [rust-analyzer 的 ra_ap_mbe](https://docs.rs/ra_ap_mbe/0.0.273/ra_ap_mbe/) 与 [cfg-expr](https://docs.rs/cfg-expr/0.18.0/cfg_expr/)，无宿主导入，线性内存上限 64 MiB。展开最多 8 层、256 次调用，输出另有大小限制。工具安装不完整、模块摘要不符属于工具错误，退出 2。源码超出可审范围则在模型里保留需复核的证据。

维护者可以在 Linux x86-64、Rust 1.85.1 环境重建。首次获取受锁文件保护的依赖需要网络，随后构建断网。脚本默认从临时目录构建并比对字节。[重建日志](evidence/wasm-rebuild.txt)和[第三方声明](../../compiler/adapters/extra/mbe/THIRD-PARTY.txt)随包提供。

```sh
rustup toolchain install 1.85.1 --profile minimal --target wasm32-unknown-unknown
export RUSTUP_TOOLCHAIN=1.85.1
(cd compiler/adapters/extra/mbe && cargo fetch --locked --target wasm32-unknown-unknown --target x86_64-unknown-linux-gnu)
unshare -Ucn bash compiler/adapters/extra/mbe/build.sh
unshare -Ucn npm run test:rust:targets
```

[验收总表](verification.md) · [相同代码上的工具对照](comparison.md) · [语言与互调范围](interop.md) · [不确定调用证据](evidence/dispatch-options.png)
