# 适配器开发与验收

[语言覆盖](interop.md) · [注册与校验](../../compiler/facts.mjs) · [可执行的最小适配器](../../compiler/test/engine.test.mjs) · [CI 约束](production.md)

## 哪一层负责判断

| 问题 | 处理位置 |
| --- | --- |
| 文件里有哪些真实的声明、调用、引用和读写 | L2 受信任的前端。优先使用语言编译器和语法树，以绑定后的声明为身份 |
| 不同语言是否指向同一个函数或存储 | L2 统一引擎。依据显式的 ABI 声明或已绑定的 SQLite 客户端与表定义连接 |
| 某次写入是否越权，调用是否走对入口 | [L1 架构编译器](../../compiler/architecture.mjs)。在声明和事实之间建立唯一绑定，检查每个实体及其公开入口 |
| 调用链、PR 和导航为何指向同一行 | L1 把[写入证据](../../compiler/paths.mjs)作为原始事实列表中的索引保存在模型中。L3 从同一份 schema 2 模型取证 |

语言适配器接触不到 `invaria.json`。示例中的 `Reserve`、`Stock` 和 `inventory` 均来自目标仓库，不能写进识别逻辑。若前端需要语言参数，先在[参数校验器](../../compiler/analysis.mjs)声明受限字段。PR 的正式判定固定使用基线参数。

## 一次接入

1. 在受信工具中注册 `{id, languages, extensions, resolver, extract}`。同一扩展名只归一个适配器。能共享符号和调用语义的语言可共用一组，例如 TS 与 JS。对照[原生进程适配器](../../compiler/adapters/native.mjs)和 [TypeScript 前端](../../compiler/adapters/ecmascript.mjs)。不从目标仓库加载插件。
2. `extract(files, options)` 收到按文件名排序、冻结的路径到 UTF-8 源文映射和本组参数。[虚拟路径转换](../../compiler/layout.mjs)对一个源码根使用 `src/`，多根保留彼此相对关系。返回虚拟路径即可，公共层只转换结构化文件和符号标识。标识不能包含宿主绝对路径、随机数或构建时间。
3. 交给统一引擎逐组校验、跨语言连接、排序。遇到能指向具体状态但不清楚读写方式的使用点，记录 `unknown`。缺少声明、解析失败或不能证明调用关系时记录 `problems`，保留实际位置。工具崩溃、输出不完整或契约无效时以工具错误退出。
4. 增加 `doctor` 用的可信最小项目、命令行用例、独立运行测试、交互定位及 CI 合并测试。新增依赖须有明确版本和内容摘要。在可信端准备依赖，正式扫描时不得执行目标模块初始化、构建脚本、安装钩子或网络请求。

## 前端输出

位置来自原始文件，行号和 UTF-16 列号从 1 开始。`end` 为含末行的结束行。语法树返回字节偏移、码点或其他坐标系时，由前端转换。符号 ID 以 `文件路径#` 开头，嵌套或同名声明需保留可区分的标识。模块顶层调用方为 `文件路径#<module>`。

| 字段 | 内容与关键不变量 |
| --- | --- |
| `engine`、`files` | 分析工具和版本。恰好覆盖收到的全部文件 |
| `symbols`、`exports` | 每份声明有唯一 `id`、`name`、位置和 `kind`，取值为 `function`、`state` 或 `value`。每个导出名映射到真实声明 ID |
| `calls` | 位置、`from`、`to`。目标须为函数。单纯引用函数地址不能生成调用 |
| `accesses` | 位置、`from`、`binding`、`method`、`kind`。绑定到状态声明，操作取 `read`、`write` 或 `unknown` |
| `imports`、`problems` | 导入目标文件与名称列表。问题提供位置与非空消息。空列表也要返回 |
| 可选 `references` | 记录静态表或回调中的引用。可达写入的函数地址需要额外复核 |
| 可选 `requires`、`provides` | [C ABI 连接器](../../compiler/abi.mjs)核查链接域、外部名、声明类别、签名与唯一性 |
| 可选 `queries`、`tables` | [SQLite 连接器](../../compiler/sqlite.mjs)核实客户端、数据库与 DDL。框架原生操作须保留物理表、操作名和读写种类。标签模板中只用 `?` 代表值。单条预编译语句另可提供 `templateParameters`（0 到 256），交给 SQLGlot 核对占位符数量。动态语句和歧义表不能形成推断写入 |
| 未绑定的 `queries` | 用 `unbound: true` 表示需要复核的客户端。若只有不明调用的字面量证据，附 `hint`，含参数种类 `form`（`relation`、`statement` 或由连接器检查名称的 `member`）、调用名称 `name` 和值 `value`。连接器检查表名或 SQLGlot 的表节点，命中时只产生复核问题。中间参数不会进入调用边或持久化的语句索引 |
| 可选 `skipped` | 物理文件及范围、编译单元 `unit`，Rust 条件区间另有 `reason: "rust-cfg"`。保留未启用原因，不从跳过区间推断操作 |
| 事实内可选 `proof` | 给出 `kind`、`detail`。可附带宏定义 `origin`、拼写位置 `spelling`、展开次数序号 `occurrence` 或回调声明 `contract`。位置须通过统一校验 |
| 仅限 `problems[].proof.candidates` | 有充分依据时列出 2 到 16 个候选声明的名称和原始位置。L1 按已验证的声明补充入口属性。L2 不代填属性，也不能用候选直接生成 `calls` |

[构建配置](boundaries.md#多种构建配置)各自提取和链接，L1 判定逐一执行。一个配置中的符号不能用来补全另一配置的调用路径。

增量计算以整个前端组为单位。一组里任一文件、成员列表、根目录或参数变化均重算该组。外部连接和架构投影每次重做，缓存只活在本次比较过程中。

## 验证

```sh
node --test compiler/test/engine.test.mjs compiler/test/incremental.mjs
node compiler/cli.mjs languages
node compiler/cli.mjs scan --root examples/polyglot/hybrid
node compiler/cli.mjs draft --root examples/polyglot/hybrid
node compiler/cli.mjs doctor --root examples/polyglot/hybrid
```

用至少一组可执行的正常和绕写样本核对真实行为。再覆盖修复、动态访问、私有入口、仅放宽规则、纯规则审批、同名遮蔽、别名逃逸、错签名和文件缺失。验证失败应检查分析器或明确缩小对外声明的支持范围，不能删除未知项来让样本通过。完整离线复验见[验收记录](verification.md)与[发行说明](release.md)。
