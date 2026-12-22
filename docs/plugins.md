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
- stdio 使用一个 [JSON 清单](../examples/plugins/manifest.json)。`runtime` 为可执行文件，`args` 在入口文件之前传递，`entry` 相对清单目录。每次请求启动一个进程，以该目录为工作目录，标准输入为一个 JSON 对象，读取至 EOF。标准输出只写一个 JSON 对象，日志写入标准错误。返回原始结果或 `{"result":{...}}`，失败可返回 `{"error":{"message":"..."}}` 或使用非零退出码。默认时限 60 秒，输出缓冲上限 128 MiB。
- 必填清单字段为 `id`、`version` 和 `kind`。ID 全局唯一，以小写字母开头。语言插件还必须声明 `extensions`。同一扩展名同时只有一个语言插件处于启用状态。`configSchema` 可检查配置，`optionsKey` 对应分析配置的键，未指定时用插件 ID。
- `probe({options})` 返回 `{ok:true}`。stdio 必须处理这个请求。ESM 缺省检查清单和方法。若提供 `sample`，宿主还会调用实际分析方法并校验 IR。语言样本是文件名到内容的字典。框架和链接器使用 `{params,files?}`。内置框架和链接器的探测仅验证空输入协议，具体行为另由用例验证。

一个有效的 stdio 探测请求如下。

```json
{"protocol":3,"method":"probe","params":{"options":{}}}
```

### 语言插件

`parse({files,paths,roots,options,virtualStubs})` 接收本次要解析的文本字典、当前插件可见的所有文件路径、源码根、配置与虚拟声明。返回单文件 `LanguageIR` 或 `{byFile: {"路径": IR}}`。至少提供 `symbols` 和 `anchors`。`batch:true` 允许合并独立的脏文件请求。需要同时检查所有文件时声明 `granularity:"group"`。

- 文件坐标相对项目根，行列从 1 开始，列用 UTF-16 编码单元，`end` 为结束行且含该行。符号 ID 使用 `文件#名称`，模块顶层使用 `文件#<module>`。
- `dependencies` 收录影响解析的路径，包括尚未出现的导入候选。末尾加 `/` 表示依赖某个目录下的成员变动。直接导入和再导出目标由宿主自动补入。`surface` 可补充影响调用方的导出信息。请确保结果仅由上述输入决定。
- `anchors` 描述导入、声明、调用、访问或外部接口。携带全局唯一的 `id`、语法种类、位置和 `from`，可附加静态模块、常量参数与语法链。`boundary` 表示未被框架消费时需要报告的疑点。语言层无需认识具体框架。
- 语法错误进入 `parseErrors`。动态选择、歧义、逃逸和未建模行为进入 `uncertainties`。疑点给出 `kind`、`site`、`enclosing`、`subject`、`reason` 和 `evidence`。宿主补全身份、来源和包围代码摘要。候选最多展示 16 个位置，只有能穷尽所有候选时才可以将 `candidateSetClosed` 置真。截断时保留全体候选摘要 `setDigest`，方便检测列表之外的变化。

### 框架和链接器

`lift({file,language,ir,anchors,imported,options})` 接收单文件语言结果和直接导入文件的声明锚点。清单的 `languages` 匹配语言插件 ID，`imports` 与 `annotations` 可过滤模块和注解。必须返回 `consumedAnchorIds`。仅标记本文件内实际处理的锚点。语言请求使用 `anchorId` 关联锚点时，框架消费后由框架的请求替代。已确认的声明、终止操作和需要链接的使用点分别通过 `resources`、`operations`、`providers` 或 `consumers` 传递。

可选的 `provideVirtualStubs({language,options})` 返回名称到声明文本的映射。stdio 插件通过 `virtualStubs:true` 声明支持该方法。重名存根会被拒绝。存根变动会使使用它的语言解析缓存失效。

`link({key,dirtyLinkKeys,providers,consumers,options})` 每次处理一个发生变化的链接键。清单 `domains` 按第一个冒号前的域名匹配。链接器只能为实际使用点提供有依据的调用、引用或读写。找不到提供方、声明冲突或签名不兼容时应给出疑点，保留原始操作和候选。关闭链接器不会解除受保护资源的门禁。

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

## 分析配置与缓存

项目根的 `invaria.analysis.json` 只声明分析参数。示例见[条件编译变体](../examples/boundaries/native/invaria.analysis.json)。每次同步都产生 `default`，再按 `variants` 名称合并同名变体。最多 32 个额外变体。`clang.variants` 的内容覆盖 `defines`，`rust.variants` 可覆盖 `features`。`ecmascript.paths` 接受从别名到仓库相对路径候选列表的映射。显式设置的内部插件配置最后覆盖对应的顶层键。

内置插件以源码和依赖锁文件参与指纹。外部 ESM 指纹包括入口内容，stdio 包括清单和入口。间接依赖变化时请更新入口或版本，并重启常驻进程。对比 `sync` 和 `sync --full` 的 `factsSha` 可检查同一快照的增量一致性。`coverage` 显示实际分析范围，不能从一个通过的样例推断整门语言或某个框架已被完整建模。
