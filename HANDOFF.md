# Invaria v3 开发交接

本轮[业务绑定](docs/business-bindings.md)以 `work` 的 `c8361c2101a580094ee7b841f26ae670756a5a15` 为基线。[改造说明](docs/architecture-0.7.md)列出取舍、验证入口与适用范围。包版本为 `0.7.0`，协议和存储版本为 3。保留 0.6.0 的静态样例、上游源码切片、业务仓门禁和 GitHub 保护检查。旧工作台、运行时验证、执行回执和手写地图已退出核心。

## 一次同步的完整路径

1. [命令注册](compiler/commands/index.mjs)将独立操作组装为有序步骤。[命令内核](compiler/core/command.mjs)分配一次事务，根据每步的读写模式传入存储句柄，统一校验参数和返回值。可选步骤由命令选择，成功的写步骤统一追加 `op_log`。CLI 和 MCP 从同一份注册表生成描述。
2. [快照](compiler/core/snapshot.mjs)读取工作区或 Git 对象。源目录由调用者指定，分析配置来自快照中的 `invaria.analysis.json`。基础规则从内部策略读取，仓库中的 `invaria.json` 只在显式导入时读取。
3. [L2](compiler/ops/l2/)根据内容摘要、插件指纹、构建选项、虚拟声明和依赖计算需要重做的解析。每个语言插件返回符号、导入、导出、语法锚点等。框架按锚点提升资源语义，链接器按键匹配提供方和使用方。每层输出先校验，再进入缓存。内置框架和链接器走[坐标映射](compiler/core/coordinates.mjs)，可选符号来源只补充候选。
4. [裁决](compiler/ops/uncertainty/decisions.mjs)独立写入历史和当前状态。同步时按作用域语法、直接依赖、候选及补充目标的摘要重验。过期记录保留但不再生成补充关系，已消失的位置进入历史。构建变体参与不确定性 ID 的计算。
5. [L1](compiler/ops/l1/)把本代静态事实与有效补充关系组成判定视图，绑定模块、实体和公开入口，检查所有权、依赖、分层、环、签名及不确定性策略。路径只经过已确认的调用，写入证明停在所有者边界。受保护状态的反向可达性由同事务 SQLite 递归查询计算。[三值判定](compiler/model/reasoning.mjs)为规则、诊断与路径标出假设。
6. [L3](compiler/model/projection.mjs)从模型和静态事实自动派生模块、入口、已确认路径、未确认前沿和覆盖数据。[查询](compiler/ops/l3/navigation.mjs)和[报告](compiler/web/)使用同一投影。
7. [存储](compiler/core/store.mjs)在 SQLite WAL 事务中提交世代。同步、插件变更、策略编辑和裁决失败时，数据库回到上一次提交。读事务看到一致快照。保留世代元数据、裁决历史和当前世代各变体的事实及视图。历史世代的完整源码不在本地数据库长期留存，回看版本请用 Git 快照。

`pr` 在同一策略、插件和裁决快照下分别分析基准、候选版本，直接读取 Git 对象。它不切换分支，也不会用任意一侧覆盖当前工作区世代。两侧都使用基准提交的分析配置。仓库策略或分析配置变更时会单独列出审批要求，候选版本不能取消基准的受保护构建。`check --out` 在提交前生成报告，文件先在目标目录写入临时文件，逐个重命名替换。SQLite 事务和多个文件之间没有跨介质原子性保证。发布失败后可重新执行 `export`。

## 业务绑定的维护入口

- [业务配置](compiler/core/business.mjs)按变体和包围符号查找原始疑点，核对声明、完整候选集和证据。快照保留配置正文，独立于 L2 源码和事实。已提交世代从 `bindings_state` 和语言缓存恢复依据。不存在声明时保留旧版快照摘要。
- [预览与导入](compiler/ops/uncertainty/bindings.mjs)复用分析流程、[裁决机制](compiler/core/overlay.mjs)和历史。批量批准的撤销起点是同步重验之后，撤销不应复活旧结论。[归档恢复](compiler/ops/uncertainty/import.mjs)只核对当前已提交的事实。PR 分侧重验，候选不能提供新批准。
- [业务用例](compiler/eval/suites/business-bindings.mjs)覆盖读取、写入、候选、失效、撤销、策略、PR 和离线地图。[Saleor 验证脚本](compiler/test/validate-business.mjs)提供离线、146 文件和历史修复三种检查，见[实测报告](docs/business-validation.md)。

## 0.6.0 的回归入口

- [仓库工作流](.github/workflows/invaria.yml)在基准检出中分析候选 Git 对象。业务仓使用[独立模板](compiler/templates/consumer.yml)固定工具版本。[接入步骤](docs/gate/consumer.md)说明分支保护、审批、报告和离线演练。
- [历史回放](compiler/eval/suites/release-history.mjs)读取 0.6.0 版的 33 份静态 Git bundle。保留原策略和源码字节，不使用旧地图元数据。另两个依赖运行时验证的历史包未纳入静态套件。
- [上游样例](compiler/test/upstream.mjs)先核对原始源码与清单，再从 CLI 和 MCP 共用的命令总线调用分析。Rust 和 Saleor 的来源记录与许可证随原始文件保存。
- 旧的 Python 原型中，仍参与绑定的词法作用域和模块索引已放入[语言插件](compiler/plugins/builtin/languages/python/lib/)。旧的调用模拟与路由推断由语法锚点、插件和不确定性记录接替。地图所用的图标与许可证位于[静态资源目录](compiler/web/assets/)。

## 扩展时改哪里

| 任务 | 入口 | 验证 |
| --- | --- | --- |
| 添加命令 | `defineOp`、`defineCommand`、`compiler/commands/index.mjs` | CLI 和 MCP 的 Schema、错误和读写提示 |
| 扩展语言、框架或链接器 | [插件指南](docs/plugins.md)、[外部样例](examples/plugins/) | 插件启停、语义反例、增量与全量一致 |
| 修改架构判定 | `compiler/ops/l1` 及 `compiler/model` | 补充来源、作用域、路径、过期和回滚 |
| 修改展示 | `compiler/web` 和 `compiler/model/projection.mjs` | `npm run test:map`、`npm run test:map:eval` |
| 修改公共 IR | `compiler/core/schema.mjs`，执行 `node compiler/eval/schema.mjs` | 同步检查消费者、负例和[导出的定义](docs/schema-v3.json) |
| 修改评估 | `compiler/eval/manifest.json` 和对应 `suites` | [逐例审阅与内容指纹](docs/gate/README.md) |

根目录的 [invaria.json](invaria.json) 用工具检查自身的三项约束。操作模块不能直接导入其他操作，语言插件不能导入框架，内部 SQLite 接口由 `core/store.mjs` 持有。验收套件在临时副本内插入三处违反约束的改动，逐条确认检出。手工查看当前仓库可运行下面的命令。

```sh
node compiler/cli.mjs check --src compiler --init-from-repo
node compiler/cli.mjs findings --action block
node compiler/cli.mjs uncertainties --scope CROSS_BOUNDARY --limit 5
```

## 维护边界

- TypeScript、JavaScript、Python、SQL 以文件为解析单元。导出表面不变时停止向调用者传播。需要共享跨文件符号表的语言保守地按插件组重新解析。[查询缓存](compiler/core/cache.mjs)记录读取的输入及对应的耐久度，按反向索引传播文件和目录变动。框架对锚点或完整语言结果和导入声明做摘要，链接阶段按键重建提供方和使用方分组，输入变化才重跑对应链接器。`--full` 绕过缓存读。
- 每次同步仍会遍历选定目录、构造完整事实、运行 L1 和 L3。文件缓存不会把整轮分析变成与项目规模无关的常数开销。历史表随写入增大，当前版本没有按时间清理历史的后台任务。
- 语言插件只描述语法或可证明的绑定。外部方法、开放回调、未建模宏会保留为复核信息。今天的自检仍有跨模块复核项。不得通过删除难例、降低策略或虚构调用来消除这些提示。
- 自带插件以静态源码和锁文件内容参与缓存指纹。外部插件的入口文件或清单参与指纹，间接依赖变动时应更新入口或版本并重启常驻进程。
- 本地数据库只接受版本 3。0.7.0 的 v3 库在首次写事务中补表，0.6.0 等更早版本需单独初始化。请保留旧项目的源码和策略副本，并在新目录显式初始化。插件和规则的导入步骤见[使用说明](docs/usage.md)。
