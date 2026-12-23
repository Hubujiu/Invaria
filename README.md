# Invaria

在不运行目标程序的前提下，从源码回答三个问题。**谁能修改一份状态，哪些调用抵达了写入点，还有哪些位置需要人来判断？**

Invaria 把已证实的调用与读写、动态行为和解析错误分别记录。可按规则查看结论依赖的人工或 AI 裁决、待复核位置和条件编译盲区。CLI、MCP、离线地图、Markdown 和 SARIF 共用同一代分析结果。

[交接与设计](HANDOFF.md) · [命令和策略](docs/usage.md) · [业务绑定](docs/business-bindings.md) · [插件协议与边界](docs/plugins.md) · [业务仓门禁](docs/gate/consumer.md) · [验收和实测](docs/gate/README.md) · [Schema v3](docs/schema-v3.json)

**[三层架构第一版](docs/architecture-v1.md)** 提供可运行的三语言示例，展示如何证明读写、排除特定操作、独立复核动态行为并撤回失效结论。包版本仍为 `0.7.0`，协议和存储版本仍为 3。参见[跨项目实测](docs/generalization.md)、[分阶段设计](docs/architecture-0.7.md)和[已有状态库的升级说明](docs/usage.md)。

## 先看一个真实路径

在本仓库根目录运行。需要 Node.js 24、npm、Git、Python 3.12 和 pip。Python 语言使用标准库 AST。其他语言和 SQL 的分析依赖由第二条命令安装到本仓库的 `node_modules`，使用带哈希的二进制包清单。

```sh
npm ci --ignore-scripts
npm run setup:analysis
npm run demo
node compiler/cli.mjs find "同一订单重试" --root examples/market --limit 1
node compiler/cli.mjs route stock reserve --root examples/market
```

查看 [示例地图](output/market/index.html)。`route` 会单列首个外部调用点和调用总数。沿 `inventory` 的 `reserve` 入口，可以看到 `hold` 对 `ledger` 中 `stock` 的写入。点文件名查看同步当时的源码。`Ctrl/⌘ K` 或 `/` 搜索，`Esc` 关闭弹窗。报告无需联网。

运行 `npm run demo:architecture` 可查看三语言示例的[初始路径](output/architecture-v1/evidence.html)、[模拟单点裁决](output/architecture-v1/reviewed.html)和[依据变化后的撤回](output/architecture-v1/changed.html)。用本地预设回答验证同一操作的读写、审批和失效，不调用远程模型。详见[运行步骤](docs/architecture-v1.md#运行三语言示例)。

运行 `npm run demo:review` 可在临时目录重现[四类关系](output/review/index.html)和[版本对照](output/pr/index.html)。示例故意加入越权写入，模拟两位复核者，并编辑已裁决的函数触发过期。示例中的阻断是预期行为，所有裁决都标为演示。脚本只在临时 Git 仓库中生成对照提交。

## 接入自己的项目

将 `PROJECT` 换成项目路径。默认扫描 `src`，用 `--src app,lib` 指定多个互不重叠的目录。

```sh
PROJECT=/path/to/project
node compiler/cli.mjs sync --root "$PROJECT"
node compiler/cli.mjs coverage --root "$PROJECT"
node compiler/cli.mjs assumptions --root "$PROJECT"
node compiler/cli.mjs history --root "$PROJECT" --limit 5
node compiler/cli.mjs uncertainties --root "$PROJECT" --status pending
node compiler/cli.mjs check --root "$PROJECT" --out output/invaria
```

尚未导入策略时，工具按目录推导模块。此时没有用户声明的实体保护，`pass` 只反映现有规则和已建模的事实。项目已有可信的 [invaria.json](examples/market/invaria.json) 时，用 `sync --init-from-repo` 一次性导入。若已存在内部策略，需显式执行 `policy import` 才会覆盖。`policy export` 负责把最新内部策略写回项目。

- `verdict` 表示门禁动作。`truth` 表示采纳有效裁决后的结论，`staticTruth` 只看静态证据。例子中即使门禁为 `pass`，依赖 AI 补充调用的路径仍会显示 `staticTruth: "unknown"`。用 `assumptions --actor ai` 可逐条定位。
- 新裁决绑定语法结构、直接依赖和候选证据。普通注释或行号变化可保留裁决。用 `history` 查看已提交的操作，`undo` 撤销最近一笔可逆的策略、裁决或插件变更。用 `resolutions export` 导出可审阅的裁决。
- `check` 和 `pr` 遇到阻断返回退出码 1，`review` 和 `pass` 返回 0。命令、环境或契约错误返回 2。`sync` 用于更新状态，门禁脚本请使用 `check`。
- `watch` 持续同步，`node integrations/mcp/server.mjs --root "$PROJECT"` 启动本地 stdio MCP。查询默认读取最新提交的世代。运行 `node compiler/cli.mjs --describe` 可查看全部参数、返回契约和操作序列。
- `.invaria/state.sqlite`、JSON 与 HTML 报告都含源码。请将状态目录、私有报告加入目标仓库的忽略规则，按源码的访问级别保管。删除状态会丢失本地裁决历史。
- 内置分析器只读源码，不运行被分析项目的构建、测试、数据库驱动或模块初始化。安装的插件有当前用户的执行权限，只安装可信代码。

## 区分读写路径和待审线索

在上面的示例同步后，按入口分别查看写入见证、尚未确认的路径和仍需补证的位置。

```sh
node compiler/cli.mjs effects reserve --kind write --root examples/market
node compiler/cli.mjs effects reserve --view possible --group-by operation --root examples/market
node compiler/cli.mjs effects reserve --view frontiers --root examples/market
```

仅传入回调、注册处理器或声明存储不会自动产生执行关系。一个操作可能触及多份资源。缺失目标、输入或部署依据时，部分建议会列出 `coverageGaps`，正式路径保持原状。参见[查询示例](docs/usage.md#按操作区分路径)和[跨项目验证](docs/generalization.md)。

## 用业务依据补充静态分析

如果动态分派受允许列表、注册表或框架配置控制，可以在项目根目录写 [invaria.bindings.json](examples/bindings/invaria.bindings.json)。`bindings preview` 列出匹配位置、目标和依据。`bindings import` 显式写入可追溯的裁决。默认只增加候选，确认覆盖完整后才能用 `complete: true` 补充调用或读写。同步会重验业务依据，旧裁决失效后停止提供关系。

按[业务绑定指南](docs/business-bindings.md)可复现一次从阻断、采纳到撤回的过程。[Saleor 实测](docs/business-validation.md)中，7 条配置覆盖 12 个动态位置，补入 13 条调用，另有 3 个位置只给候选。调整库存管理器后 10 个相关裁决过期，其他绑定继续有效。

### 让 AI 起草业务声明

先运行 `sync`，再用 `bindings context` 查看单个疑点会附带的源码。按[模型配置和复核指南](docs/ai-provider.md)配置两个独立会话后，`bindings generate` 并行分析同一份静态证据，把一致的正向候选写进同一个业务文件。生成不会自动批准。用 `bindings reviews` 查看两份意见，用 `bindings preview` 核对关系，再按预览摘要显式导入。默认关闭模型调用，`watch --reanalyze` 可在依据变化后重新分析。

[六种语言的跨项目验证](docs/generalization.md)覆盖 39 个公开仓库。在资源组，静态确认和开放候选合计覆盖 233/274 个已知读取、180/221 个已知写入。各有 41 个未覆盖，负例上另有 5 个读候选和 2 个写候选。这里的命中不能直接计为完整入图。[另 4 个仓库的首次盲测](docs/gate/evidence/release-holdout/METHODS.md)中读覆盖 22/25，写覆盖 16/18。架构第一版开封后复测为 23/25 和 16/18。

[Saleor 写入实验](docs/saleor-ai.md)固定了原来的 223 个疑点。Django 静态规则判明 200 处，对余下 23 处回放两路独立意见，生成 [6 条写入候选](docs/gate/evidence/current/saleor-resource-bindings.json)。5 处同时识别到模型和逻辑文件存储，后端仍有多个可能，均保留为部分候选。模拟批准后完整写入关系覆盖 19/24，17 条无写入意见继续待审。

[早期 Django 留出实验](docs/django-validation.md)从 8 个仓库的源码独立抽取 237 个调用位置。最后一组留出的 21 个写入位置初次只识别到 8 个，补入两个模型文件后识别到 14 个。新增的 6 处均漏掉了信号触发的历史表写入。可下载[离线复核表](docs/gate/evidence/django-review.html)检查明确漏判、目标多报、漏报和未匹配的位置。

## 验证改动

离线交互测试需要本机 Chromium 或 Chrome。可用 `INVARIA_CHROMIUM` 指定二进制路径。开发时先跑针对性检查。保存了原始证据时可以离线重算，再在代码稳定后做完整验收。

```sh
npm run test:contract
npm run test:generalization -- --archive
npm run verify:all
```

`test:contract` 先检查查询、建议、审批、撤回与离线报告是否一致。`test:generalization -- --archive` 从已存证据生成跨项目离线报告。用 `--fetch --check` 从固定源码重新计算。

`verify:all` 包含 `npm test`、`eval:audit`、`eval:check` 和 `eval:diff`。`npm test` 覆盖 0.6.0 的离线 Git 历史对照、上游源码切片和 GitHub 门禁演练。可用 `npm run test:consumer` 单独复测业务仓接入。`eval:sync` 检查清单与实际注册表。`eval:check` 会重新执行所有用例并比较逐例结果和输入指纹。时间和 token 预算单独呈现。参见[离线验收看板](docs/gate/evidence/eval-v3.html)和[复核流程](docs/gate/README.md)。

## 支持范围

内置 TypeScript、JavaScript、Python、Java、Go、C、C++、Rust、C#、Kotlin、Scala、Swift、PHP、Ruby、Lua、Dart 和 SQL 分析器。C 与 C++ 共享一个插件，TypeScript 与 JavaScript 共享一个插件。不同语言的分析深度不同，支持的语法、框架和静态绑定条件见[能力说明](docs/plugins.md)。

静态路径说明一条源码中的依赖或可能执行的写入链。它不能证明该分支一定执行、业务结果正确或数据库事务已经成功。未识别到关系也不能排除运行时行为。
