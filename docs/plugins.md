# 插件与静态分析边界

用户决定安装哪些插件。**插件拥有当前用户的执行权限。** ESM 在当前进程加载，stdio 在子进程运行。两者都能读写文件、发起网络请求。Schema 约束返回值的结构，无法限制插件代码的行为。只安装可信来源，也只使用可信的 `.invaria` 状态目录。普通同步不会根据目标仓库的 `package.json` 或分析参数自动装载新程序。

## 用三个插件分析一行代码

在仓库根目录执行。下面的脚本将样例复制到临时目录，避免改变仓库中样例的本地状态。三个插件的源码分别是 [语言](../examples/plugins/language.mjs)、[框架](../examples/plugins/framework.mjs) 和 [Python 链接器](../examples/plugins/link.py)。

```sh
CLI="$PWD/compiler/cli.mjs"
TMP="$(mktemp -d)"
cp -R examples/plugins "$TMP/"
PROJECT="$TMP/plugins/sample"
node "$CLI" plugin install ../language.mjs --root "$PROJECT"
node "$CLI" plugin install ../framework.mjs --root "$PROJECT"
node "$CLI" plugin install ../manifest.json --root "$PROJECT"
node "$CLI" plugin probe link-demo --root "$PROJECT"
node "$CLI" sync --root "$PROJECT"
node "$CLI" facts --root "$PROJECT"
```

1. 语言解析器识别 `event.demo` 的 `send` 指令，返回 `start` 符号和调用锚点。
2. 框架消费锚点，声明名为 `channel` 的资源，提出 `message:channel` 的链接请求。框架还提供一条虚拟声明，示例解析器用它标注符号。
3. 链接器在当前快照内找不到接收者，返回原因码 `NO_RECEIVER` 的疑点。此时没有确定的调用边。

```sh
node "$CLI" plugin config fw-demo --config '{"name":"queue"}' --root "$PROJECT"
node "$CLI" plugin disable link-demo --root "$PROJECT"
node "$CLI" uncertainties --root "$PROJECT"
node "$CLI" plugin enable link-demo --root "$PROJECT"
node "$CLI" plugin remove link-demo --root "$PROJECT"
node "$CLI" plugin remove fw-demo --root "$PROJECT"
node "$CLI" plugin remove lang-demo --root "$PROJECT"
```

停用链接器后，未处理的 `message:queue` 会留下 `unmodeled-boundary`。重新启用可恢复链接器的解释。内置插件可以停用。`remove` 只移除外部插件注册，不删除源码。每次变更都会同步。协议错误、进程失败或规则无法绑定时，事务回滚，原世代仍可查。应用外部的文件等副作用无法随 SQLite 事务回滚。

## 接口约定

完整字段见 [Schema v3](schema-v3.json)。实现可参考[加载器](../compiler/plugins/loader.mjs)和[内置注册表](../compiler/plugins/builtin/index.mjs)。

- ESM 导出 `manifest` 和对应函数，或默认导出包含这些成员的对象。`plugin install` 接受相对项目根的文件、绝对路径或已可从该项目解析的包名。安装时会先加载和探测插件。
- 单次 stdio 使用一个 [JSON 清单](../examples/plugins/manifest.json)。`runtime` 为可执行文件，`args` 在入口文件之前传递，`entry` 相对清单目录。每次请求启动一个进程，以该目录为工作目录，标准输入为一个 JSON 对象，读取至 EOF。标准输出只写一个 JSON 对象，日志写入标准错误。返回原始结果或 `{"result":{...}}`，失败可返回 `{"error":{"message":"..."}}` 或使用非零退出码。默认时限 60 秒，输出缓冲上限 128 MiB。
- 必填清单字段为 `id`、`version` 和 `kind`。ID 全局唯一，以小写字母开头。语言插件还必须声明 `extensions`。同一扩展名同时只有一个语言插件处于启用状态。`configSchema` 可检查配置，`optionsKey` 对应分析配置的键，未指定时用插件 ID。
- `probe({options})` 返回 `{ok:true}`。stdio 必须处理这个请求。ESM 缺省检查清单和方法。若提供 `sample`，宿主还会调用实际分析方法并校验 IR。语言样本是文件名到内容的字典。框架和链接器使用 `{params,files?}`。内置框架和链接器的探测仅验证空输入协议，具体行为另由用例验证。

一个有效的 stdio 探测请求如下。

```json
{"protocol":3,"method":"probe","params":{"options":{}}}
```

### 常驻 stdio

默认的 `transport: "oneshot"` 保留上面的协议。选择 `transport: "jsonrpc"` 时，插件循环读取 UTF-8 JSON 行，每条请求和响应各占一行。它和单次协议可以使用同一个入口，见[双协议链接器](../examples/plugins/link.py)和[常驻清单](../examples/plugins/worker.json)。先移除 `link-demo` 的旧注册，再安装 `worker.json`，避免 ID 冲突。

```jsonl
{"jsonrpc":"2.0","id":1,"method":"probe","params":{"options":{}}}
{"jsonrpc":"2.0","id":1,"result":{"ok":true}}
{"jsonrpc":"2.0","id":2,"method":"link","params":{"key":"message:jobs","providers":[],"consumers":[],"dirtyLinkKeys":["message:jobs"],"options":{}}}
{"jsonrpc":"2.0","id":2,"error":{"code":-32603,"message":"Link failed"}}
```

- `id` 由宿主分配，响应必须原样返回且仅含 `result`、`error` 中的一项。响应每帧最多 128 MiB，标准输出不能写日志。插件应只依赖本次输入，不能把前一请求的目标文件或配置当作默认值。
- CLI 在同一条命令的多文件、变体和 PR 两侧复用进程。`watch` 和 MCP 在会话内复用，结束时释放。通过 Node API 批处理可用 [WorkerPool](../compiler/plugins/worker.mjs) 的 `pool.run(async () => …)` 包裹多次 `bus.dispatch`，在 `finally` 中调用 `pool.close()`。
- 每个会话最多保有 16 个工作进程。默认时限 `timeoutMs: 60000`，内置 Python 分析器为 90 秒。到达 `maxRequests: 1000` 回收，Linux 另按 `maxRssMb: 512` 采样进程常驻内存。无 procfs 时仅按请求数和生命周期回收。超时、崩溃或通道损坏会终止本次请求并回滚写事务。后续请求自动拉起新进程，宿主不会重放可能已经执行过的请求。这些是工程保护，无法隔离恶意插件。

### 语言插件

`parse({files,paths,roots,options,virtualStubs})` 接收本次要解析的文本字典、当前插件可见的所有文件路径、源码根、配置与虚拟声明。返回单文件 `LanguageIR` 或 `{byFile: {"路径": IR}}`。至少提供 `symbols` 和 `anchors`。`batch:true` 允许合并独立的脏文件请求。需要同时检查所有文件时声明 `granularity:"group"`。

- 文件坐标相对项目根，行列从 1 开始，列用 UTF-16 编码单元，`end` 为结束行且含该行。符号 ID 使用 `文件#名称`，模块顶层使用 `文件#<module>`。
- `dependencies` 收录影响解析的路径，包括尚未出现的导入候选。末尾加 `/` 表示依赖某个目录下的成员变动。直接导入和再导出目标由宿主自动补入。`surface` 可补充影响调用方的导出信息。请确保结果仅由上述输入决定。
- 可选 `syntax.scopes` 是从本文件符号 ID 到规范化语法 SHA-256 的字典。模块使用 `文件#<module>`。`syntax.dependencies` 为每个作用域列出直接读取的符号 ID。宿主会合并实际调用、引用和读写依赖。请只在能保留字面量、运算符、有效换行和语句嵌套时提供此字段。缺省将按原文重验。
- `anchors` 描述导入、声明、调用、访问或外部接口。携带全局唯一的 `id`、语法种类、位置和 `from`，可附加静态模块、常量参数与语法链。`boundary` 表示未被框架消费时需要报告的疑点。语言层无需认识具体框架。
- 语法错误进入 `parseErrors`。动态选择、歧义、逃逸和未建模行为进入 `uncertainties`。疑点给出 `kind`、`site`、`enclosing`、`subject`、`reason` 和 `evidence`。宿主补全身份、来源和包围代码摘要。候选最多展示 16 个位置，只有能穷尽所有候选时才可以将 `candidateSetClosed` 置真。截断时保留全体候选摘要 `setDigest`，方便检测列表之外的变化。

### 不同语言如何共用同一条证据规则

先看[插件字段](../compiler/core/schema.mjs)和[宿主校验](../compiler/core/facts.mjs)。插件只描述实际可见的语法、来源和操作。宿主绑定输入、检查覆盖范围并处理审批和失效。新增语言时可先用[独立的操作测试](../compiler/test/operation-evidence.test.mjs)和[六种语言的实参测试](../compiler/test/argument-gaps.test.mjs)核对以下区别。

| 语法事实 | 可以证明什么 | 仍缺什么 |
| --- | --- | --- |
| `syntax.flow` 中的实参、返回、别名和成员选择 | 某次调用中某个操作数来自哪个符号或参数槽 | 其他调用者的输入不能补齐本次缺失的实参 |
| 显式操作与接收者协议 | 当前方法可能在哪个对象上读或写。同一更新可分别报告旧值读取和写回 | 方法拼写、回调注册或函数值逃逸都无法独立证明实际调用 |
| `execution` 和消费操作 | 返回值被等待、迭代或进入上下文后的执行条件 | 调用工厂或构造生成器本身不能证明主体执行 |
| `syntax.guardInputs` 和分支条件 | 由本次有依据的实参筛选分支 | 未知输入仍需保留不能排除的分支 |
| `dispatchWindows` 与 `dispatchBlocked` | 某次分派能够进入的代码范围，或首次等待前没有可执行窗口 | 窗口限制不能扩展成整个函数的已确认调用 |

外部插件在 `SymbolFact.execution` 上只可直接设置 `await`。迭代器和上下文协议使用 `syntax.flow` 的 `channel: "iterator"` 表示生产与消费，生产端使用 `store`，消费端使用 `invoke`。宿主按 `sync`、`async`、`enter` 或 `async-enter` 校验并关联独立主体。

窗口的起止位置按源文件核对，列为从 1 开始的 UTF-16 码元，终点 `endColumn` 不含在范围内。保留独立的分支和通信条件。不能把首次启动等待与处理一条已收到的消息混为一谈。

### 框架和链接器

`lift({file,language,ir,anchors,imported,options})` 接收单文件语言结果和直接导入文件的声明锚点。清单的 `languages` 匹配语言插件 ID，`imports` 与 `annotations` 可过滤模块和注解。必须返回 `consumedAnchorIds`。仅标记本文件内实际处理的锚点。语言请求使用 `anchorId` 关联锚点时，框架消费后由框架的请求替代。已确认的声明、终止操作和需要链接的使用点分别通过 `resources`、`operations`、`providers` 或 `consumers` 传递。

可选的 `provideVirtualStubs({language,options})` 返回名称到声明文本的映射。stdio 插件通过 `virtualStubs:true` 声明支持该方法。重名存根会被拒绝。存根变动会使使用它的语言解析缓存失效。

`link({key,dirtyLinkKeys,providers,consumers,options})` 每次处理一个发生变化的链接键。清单 `domains` 按第一个冒号前的域名匹配。链接器只能为实际使用点提供有依据的调用、引用或读写。找不到提供方、声明冲突或签名不兼容时应给出疑点，保留原始操作和候选。关闭链接器不会解除受保护资源的门禁。

内置框架另有两个内部步骤。[`indexDeclarations`](../compiler/ops/l2/frameworks.mjs) 按快照索引可能在其他文件改写接收者的声明，匹配到的锚点和所在文件参与缓存重验。[`bindResources`](../compiler/ops/l2/linkers.mjs) 在汇总导出后解析资源身份，在本代事实副本上补充字段、存储和实现依据。两步都只在启用相应内置插件时执行。外部插件协议保持不变。Django 对不确定的派发、求值和后端的处理见[三层分析的边界](architecture-0.7.md#管理器求值与跨资源写入)。

### 同一操作涉及多个存储

资源声明中的 `fileFields` 可指出复核相关的逻辑存储。插件要为本次操作增加可能的写入，还需在疑点中提供 `storageUses`，每项记录 `from`、`method` 和 `storage`。无法确定目标时可使用 `storage: null`，部分依据应标 `incomplete`。自动建议缺失依据时保留待审。人工补入的关系依照[业务绑定](business-bindings.md)单独留存。

用 `storageClass`、`storageInputs`、`storageProviders` 等记录实现和选择依据。提供者条目包括 `id`、`bases`、`methods`。改变基类、实现方法或配置会改变关联证据，声明本身不授予存储权限。[独立的流式存储插件测试](../compiler/test/resource-coverage.test.mjs)演示主日志、副本、只读配置和无关声明如何区分。宿主按能力和操作检查，规则不依赖框架名称。

### 声明式框架包

[TypeScript 样例](../examples/plugins/rules/store.json)识别从 `example-store` 引入的表、写入操作和反射调用。样例只需文本和一份 JSON 清单，分析过程不会导入该包。

```sh
CLI="$PWD/compiler/cli.mjs"
PROJECT="$(mktemp -d)"
mkdir "$PROJECT/src"
cat > "$PROJECT/src/events.ts" <<'TS'
import {auditTable,write,reflect} from 'example-store'
export const audit = auditTable
export function run(key: string) {
  write('audit')
  write(key)
  reflect()
}
TS
node "$CLI" plugin install "$PWD/examples/plugins/rules/store.json" --root "$PROJECT"
node "$CLI" facts --root "$PROJECT"
node "$CLI" uncertainties --root "$PROJECT"
```

`write('audit')` 通过 `sql:audit` 链接到声明。`write(key)` 保留 `dynamic-key`，`reflect()` 保留 `reflection`。另一个文件里同名的本地函数不会匹配这里的模块条件。

| 字段 | 含义 |
| --- | --- |
| `kind`、`languages`、`rules` | 清单类型为 `framework`。限定语言插件 ID，至多 256 条规则，单个锚点采用第一条匹配规则 |
| `match` | 必须指定锚点 `kind`。可同时约束 `module`、`root`、声明 `name`、`annotation`、末端 `method`、完整方法链 `chain` 或 `query`。声明初始化表达式使用 `value` 中的词法来源 |
| `emit.kind` | `resource` 需要带符号的声明，产生资源和提供方。`read`、`write` 产生操作与消费方。`uncertainty` 显式声明疑点，支持 `issueKind` 和 `message` |
| `emit.domain` 和 `emit.name` | 资源和操作必填。名称可写常量、`$name`、`$method`、末端调用的 `$arg0` 或指定链段的 `$0.arg0`，索引从零开始。参数必须是已证实的字符串字面量。动态接收者或不支持的资源名留下复核项 |

[Java 队列示例](../examples/plugins/rules/queue.json)另用同目录的 [send.scm](../examples/plugins/rules/send.scm) 匹配 `Queue.send`。查询文件最多 64 KiB，清单只指定一种现有 Tree-sitter 语法。支持 Java、Go、Rust、C#、Dart、Kotlin、Lua、PHP、Ruby、Scala、Swift。用 `@site` 捕获的节点起点必须与已有锚点一致。查询只筛选锚点，不凭文本生成绑定。主机检查查询编译、匹配限制和返回位置，查询变化会使该包失效。按普通锚点匹配时无需解析第二棵树。需要跨文件推断或自定义存根时继续使用编程接口。

### 可选符号来源

`kind: "symbol-provider"` 插件接收 `symbols({files,points,options})`，返回 `{hints:[{site,definition}],skipped?:string[]}`。输入是匹配语言的快照文本和开放疑点位置，行列遵守同一套 UTF-16 约定。只接受请求内的位置和可唯一对应到已声明函数或状态的目标。`uncertainty.evidence.symbolHints` 保留插件 ID 与符号 ID。`refs --kind unknown` 和作用域分析会考虑候选，候选不会关闭开放集合、降低已有风险等级或单独生成确定边。`coverage.symbolProviders` 可查已查询位置、候选数及跳过的文件。

- [SCIP 清单](../examples/plugins/symbols/scip.json)的 `index` 指向同目录的二进制 Protobuf 索引，限 128 MiB。请将示例复制到存放索引的受信目录。文档 `relativePath` 相对被分析项目的根目录，必须声明 UTF-8、UTF-16 或 UTF-32 位置编码。宿主逐文件核对 `Document.text`。索引未内嵌正文时，`digests` 指向由索引生产方在同一版本生成的 JSON 字典。键为项目相对路径，值为源码的 SHA-256，以 64 个小写十六进制字符表示。路径相同但正文过期、校验信息不足或缺失编码的文档不会提供候选。支持传统 `range` 和 `typedRange`。
- [Pyright 清单](../examples/plugins/symbols/pyright.json)要求可信环境的 PATH 中已有 `pyright-langserver`。安装清单后可运行 `watch`。LSP 使用标准的 `Content-Length` 帧，初始化后通过 `didOpen`、`didChange`、`didClose` 管理虚拟文件，并查询 `textDocument/definition`。服务需要支持 UTF-16、打开和关闭文档、全量或增量缓冲区同步及定义查询。宿主只发送无工作区根的虚拟缓冲区，拒绝服务端发起的编辑。插件进程本身仍拥有操作系统赋予的权限。需要构建系统、真实磁盘路径或其他编码的服务可能无法提供完整结果。
- 两个内置桥接器都须显式安装清单，首次使用时才加载其 npm 可选依赖。仅分析内置语言可以省略可选包。完整 Eval 需要安装开发依赖和可选依赖。清单中的 `runtime` 与参数由用户信任，安装前核对服务实现、工作目录和数据访问范围。

例如，一个索引只含 `src/a.ts`，生成索引时可在对应项目根目录运行以下命令。多文件项目将其余相对路径依次放在 `src/a.ts` 后面。应将 `sources.json` 与 `index.scip` 一起保留。在另一版源码上补生成摘要会破坏版本校验。

```sh
node --input-type=module - src/a.ts > sources.json <<'JS'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
const entries = process.argv.slice(2).map(file => [
  file, createHash('sha256').update(readFileSync(file)).digest('hex')
])
console.log(JSON.stringify(Object.fromEntries(entries), null, 2))
JS
```

## 内置能力和边界

| 范围 | 可使用的静态证据 | 有意保留的边界 |
| --- | --- | --- |
| TypeScript、JavaScript | TypeScript AST、词法符号、相对导入、显式路径别名、再导出、部分 CommonJS、Map 和 Set 访问 | 不加载目标项目的包、构建器或 tsconfig 插件。动态键、可变别名、返回的可调用对象需要复核 |
| Python | CPython AST、词法作用域、包路径、显式导入和别名 | 不导入目标模块。装饰器、反射、重名包和开放回调可能无法静态绑定 |
| C、C++ | libclang 18，封闭虚拟文件系统，显式头文件和整数宏，默认 C23 与 C++17 | 目标为 `x86_64-unknown-linux-gnu`，使用 `-nostdinc`。没有主机头文件、构建命令或完整工具链。不能唯一确定的宏、间接调用和虚调用保留疑点 |
| Rust | Tree-sitter、已声明的 feature、可见函数和显式 C ABI | 不运行 Cargo、过程宏和构建脚本。未建模的宏和动态派发保留疑点 |
| Java、Go、C#、Kotlin、Scala、Swift、PHP、Ruby、Lua、Dart | Tree-sitter 语法树、局部声明、跨文件静态名称与限定调用 | 只覆盖各语言实现的语法形态，无法替代完整类型检查、运行时加载或动态派发 |
| SQL 与客户端 | SQLGlot 提取 DDL 和 DML，结合已识别的客户端、库和表声明绑定 | 不连接数据库。仅支持有限的静态连接和语句形态。动态 SQL、身份冲突、未绑定句柄单列复核 |
| 跨语言接口 | 显式外部声明、符号、支持的 ABI 签名和平台 | 缺少声明、同名多提供者或签名不兼容时不生成确定边 |

内置框架覆盖 Node、Python 和 C 的 SQLite 客户端，Knex、Kysely、Drizzle、Django、SQLAlchemy、JDBC、Go SQL、rusqlite、ctypes、cgo、P/Invoke 和未绑定查询识别。具体支持的写法见[框架实现](../compiler/plugins/builtin/frameworks/)与[回归样例](../examples/)。运行 `node compiler/cli.mjs plugin list` 获取当前项目的准确清单。

Django 规则沿解析出的模型、管理器、QuerySet 及可证明的别名追踪调用链。能确定接收者时，`using`、`prefetch_related`、`select_for_update` 等只构造查询，后者配置求值时的锁。`iterator` 计入读取路径，QuerySet 上的 `_raw_delete` 计入写入。终结方法返回值不能继续按 QuerySet 处理。覆盖求值钩子、运行时替换和无法追踪的自定义方法会保留疑点。类外动态赋值、第三方扩展和运行时信号仍可能超出静态证据范围。参见[正反例](../compiler/test/django-semantics.test.mjs)和 [Saleor 试验](saleor-ai.md)。

## 分析配置与缓存

项目根的 `invaria.analysis.json` 只声明分析参数。示例见[条件编译变体](../examples/boundaries/native/invaria.analysis.json)。每次同步都产生 `default`，再按 `variants` 名称合并同名变体。最多 32 个额外变体。`clang.variants` 的内容覆盖 `defines`，`rust.variants` 可覆盖 `features`。`ecmascript.paths` 接受从别名到仓库相对路径候选列表的映射。显式设置的内部插件配置最后覆盖对应的顶层键。

内置插件以源码和依赖锁文件参与指纹。外部 ESM 指纹包括入口内容，stdio 包括清单和入口。声明式框架包还包含查询内容，SCIP 包含索引字节及校验清单。间接依赖变化时请更新入口或版本，并重启常驻进程。对比 `sync` 和 `sync --full` 的 `factsSha` 可检查同一快照的增量一致性。`coverage` 显示实际分析范围，不能从一个通过的样例推断整门语言或某个框架已被完整建模。
