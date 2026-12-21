# 首批五种语言与适配器接口

> 历史阶段记录，保留原测试口径。当前版本请以[验收总表](verification.md)、[语言范围](interop.md)和[适配器契约](adapters.md)为准。

[当前 16 种语言与 Rust → C++ → C 验证](interop.md) · 本文保留首批五种语言的细节与独立复验命令。

[运行](#运行) · [适配器接口](#新增语言) · [五语验收](#五语验收) · [混合仓库](#混合仓库) · [方案对照](comparison.md) · [门禁与独立审批](README.md#ci-信任边界)

在 [TypeScript](../../examples/polyglot/typescript/invaria.json)、[JavaScript](../../examples/polyglot/javascript/invaria.json)、[Python](../../examples/polyglot/python/invaria.json)、[Java](../../examples/polyglot/java/invaria.json)、[Go](../../examples/polyglot/go/invaria.json) 中，下面的规则文件逐字节相同。`ledger` 保存库存，`inventory` 是唯一写入方，其他模块只能从 `Reserve` 进入库存模块。商品目录可直接查询余额。即使在语言层面导出了 `Hold`，它仍属于架构内部。

```json
{
  "modules": {
    "orders": "src/orders",
    "catalog": "src/catalog",
    "inventory": "src/inventory",
    "ledger": "src/ledger"
  },
  "entities": {
    "stock": { "binding": "ledger#Stock", "owner": "inventory", "public": ["Reserve"] }
  }
}
```

`stock` 是业务实体名。`Stock` 和 `Reserve` 是模块导出名，保留大小写。换语言或移动模块内的文件，无需改规则。同名引用必须落到唯一声明。入口或状态缺失、二义性和重复所有权都会阻断。不同项目导出的实际命名不同时，需使用各自的导出名。旧的文件锚点仍可用于消歧。

## 运行

从仓库根目录执行。实测 Node 24.22.3、TypeScript 5.9.3、CPython 3.12.14、OpenJDK 21.0.13 和 Go 1.26.12。先准备 Git 和锁定依赖，离线交付包可跳过安装。

```sh
npm ci --ignore-scripts
node compiler/cli.mjs scan --root examples/polyglot/python
node compiler/cli.mjs draft --root examples/polyglot/python
node compiler/cli.mjs check --root examples/polyglot/python --out output/python
node compiler/cli.mjs route stock Reserve --model output/python/model.json --root examples/polyglot/python
npm run demo:multi
node compiler/cli.mjs route boxes Reserve --model output/mixed/model.json
node compiler/cli.mjs map --model output/mixed/model.json --out output/redrawn
```

- 按 `src/` 实际文件选择工具。只分析 TS/JS 时无需 Python、Java、Go。Python 默认 `python3`，Java 默认 `java` 且须包含 `jdk.compiler`，Go 默认 `go` 且须是 Go SDK。非标准安装用 `INVARIA_PYTHON`、`INVARIA_JAVA`、`INVARIA_GO` 指定可执行文件路径。缺少工具、扩展名无人处理、子进程异常或事实不完整会以 2 退出。
- `scan` 无需规范。`draft` 从真实写入反向查找可达的对外函数，只写 stdout，需人审。例如扫描导出名 `Stock` 时会提议同名实体，维护者可将业务标识定为 `stock`。多个写入方或没有写入方时 `owner` 留空。草稿不能自动替换已审规则。
- `demo:multi` 生成 `output/mixed/index.html` 和 `model.json`。用现代浏览器直接打开 HTML 即可，模型和页面均含源码，需按源码权限保管。`route --model` 只需 Node、模型与 `compiler/` 下的 `cli.mjs`、`snapshot.mjs`、`verdict.mjs`、`route.mjs`。使用固定模型时无需安装 npm 依赖，加 `--root` 可在编辑前核验工作树是否匹配。
- `npm run verify` 验证通用门禁和原 TS 案例。`npm run verify:multi` 验证五种语言、混合仓库、CI 与浏览器。严格断网复验使用 Linux `unshare -Urn`，截图需要 Chromium，可设 `CHROMIUM`。不支持网络命名空间时可分别运行 `npm run accept:multi -- --repeat-only` 和 `npm run accept:mixed -- --repeat-only`，再运行 `npm run test:map:multi`。`isolated: false` 仅代表普通重复运行。
- 正式检查、PR、导航不调用模型或远程索引，也不执行目标代码。独立的 `npm run test:samples` 会在本机运行随工具维护的五份可信示例，验证业务结果。请在可信工具目录执行测试。

## 分层

| 层 | 输入与职责 | 扩语言时 |
| --- | --- | --- |
| [L1 架构编译器](../../compiler/architecture.mjs) | 只用规范、快照和已校验的事实。解出逻辑引用，检查写权限与公开入口，聚合跨模块证据，保留内部调用供下钻 | 无语言名、文件后缀、容器方法或编译器分支 |
| [L2 源码引擎](../../compiler/facts.mjs) | 排序快照，按适配器分组，校验每组完整性，合并并稳定排序。`facts.adapters` 记录引擎版本和实际文件清单 | 在可信工具中注册前端，提供所支持语言的事实 |
| [L3 地图](../../compiler/web/map.js) 和 [导航](../../compiler/route.mjs) | 读取同一份 schema 1 模型。地图从实体绑定识别状态声明，路由在所有者内部搜索最短写入路径 | 不根据语言分支。保留原页面、PR 视图、路由格式和命令 |

`read` 只读，`write` 由所有者执行，`unknown` 意味着触及状态却不能证明操作。后者产生 `UNCERTAIN` 并阻断。语法、解析或引用问题进入 `UNRESOLVED`。`OWNER_WRITE` 和 `PRIVATE_ENTRY` 是明确违规。还会检查无独立导入的跨模块调用。没有静态写入路径时导航会标注 `UNKNOWN`。解说绑定引擎、规则、源码和相关边，失配后隐藏旧正文。更换工具版本也可能触发复核。

## 支持范围

| 源码 | 成熟前端与状态识别 | 已验证的操作和限制 |
| --- | --- | --- |
| `.ts`、`.js`、`.mjs`、`.mts`、`.tsx`、`.jsx` | [TypeScript Compiler API](../../compiler/adapters/ecmascript.mjs)，共用 Program 和 TypeChecker。原生标量 Map、顶层 const | 相对 ESM 路径带扩展名。支持 TS 调用 JS、重导出、静态命名空间、局部不可变别名。在实参可追溯时，能识别[函数参数解构触发的库存写入](ts-dispatch.md)。JS 可用 JSDoc 确定 Map 类型。TS 严格检查，JS 仅豁免未标注形参的 TS7006。动态加载、抑制诊断、传出可写引用会阻断 |
| `.py` | [CPython AST 与现有作用域解析器](../../compiler/adapters/python_adapter.py)，模块级字典字面量或内建 dict | 显式模块导入、包转导出、局部与跨文件别名、下标赋值、删除、update 等。按标量库存维护，非完整 Python 类型分析。动态模块访问、装饰器、全局重绑定、类分派等保守阻断 |
| `.java` | [JDK JavacTask、Trees](../../compiler/adapters/JavaAdapter.java)，静态 final 标量 Map，直接 new HashMap、TreeMap 或 ConcurrentHashMap | 静态方法、显式静态导入、局部别名、put、remove、compute 等。公开入口须为公开类的 public static 方法。[泛型分派与部分反射](boundaries.md)可解析，重载歧义、未知目标和可写视图阻断。禁用注解处理，目标 classpath 为空 |
| `.go` | [go/parser 与 go/types](../../compiler/adapters/go/main.go)，包级标量 map | `src/` 作为虚拟导入根。支持快照内包、SDK 标准库、包函数、局部别名、索引更新、delete、clear。禁用模块下载和 cgo。支持稳定接收者和受限反射。外部模块、未知方法目标、编译指令、别名逃逸保守阻断 |

这五个前端覆盖自包含源码树中的库存读写。包括 Python ctypes 在内的部分前端还支持[显式 C ABI](interop.md#跨语言证据)。另支持[部分 SQLite 及数据库框架操作](boundaries.md#数据库框架实测)。模型不推断 RPC、消息总线或任意运行时反射。不同运行时不会仅凭同名形成调用边。`src/` 外的代码、动态生成的实现和任意运行时行为不在静态保证内。Java、Go 未加载项目构建文件，Python 未引入目标解释器环境，TS 未读取项目插件。遇到范围外的项目，先评估语言前端能力。

## 新增语言

在受信任的编译器中提供 `{ id, extensions, extract(sources) }`，注册到 `createEngine`。传入的 `sources` 是本组按路径排序、冻结的 `路径 → 源码` 对象。适配器看不到 L1 规则，不接受目标仓库提供的程序或图。多个语言共享同一符号世界时可共用一个适配器，TS/JS 即采用这一路径。可以在 [接口测试](../../compiler/test/engine.test.mjs) 查看最小可执行示例。

| 返回字段 | 契约 |
| --- | --- |
| `engine`、`files` | 标明实际引擎版本，逐文件覆盖分发的输入。文件不能多、漏或重复 |
| `symbols`、`exports` | 声明含唯一 `id`、`name`、`kind` 和范围，类型为 `function`、`state` 或 `value`。`文件#导出名` 映射到实际声明 ID，转导出保持同一目标 |
| `imports`、`calls` | 值依赖保留目标文件与名称。调用边用 `from`、`to` 指向确定的符号，模块初始化可从 `文件#<module>` 发出 |
| `accesses`、`problems` | 访问含 `from`、`binding`、`kind`、`method`。读写无法可靠分类时返回 `unknown`。未解证据附 `message`，不能悄悄丢弃 |

跨前端时可另外返回 `provides` 和 `requires`。提供者给出 `id`、`abi`、`name`、`signature`，使用者给出同一签名、调用方、位置和操作类型。由 [链接器](../../compiler/abi.mjs) 唯一解析才生成带 `via` 的调用或访问。未决、重复、类型冲突返回未解析项，语言前端无权直接推测其他前端的符号。

所有位置使用仓库相对 `file`，从 1 开始的 `line` 和 UTF-16 `column`，`end` 为包含末行的行号。由前端将字节偏移转成统一坐标。引擎校验坐标、端点、符号类型和覆盖，再把证据交给 L1。新增适配器还应提供受信任正例、别名写入、遮蔽、未知、错误输入、PR 放宽、断网及真实下钻测试。

## 五语验收

[CLI 与测试日志](evidence/multi-acceptance.txt) · [完整哈希与提交号](evidence/multi-report.json) · [浏览器断言](evidence/multi-browser.json) · [五份程序的运行结果](evidence/sample-runs.txt) · [克隆复验](evidence/bundle-replay.txt)

五个独立 Git 仓库从空索引启动，每组用同一规则检查 4 个模块。每种语言都解析出 2 个项目调用，其中 1 个内部调用在全景折叠，跨界投影为 3 条关系。单独运行每个可信样例，12 件库存成功预留 3 件后剩 9 件，零件数和超量请求均被拒绝且库存保持 9 件。

| 检查 | 五个项目的实际结果 |
| --- | --- |
| `check good` | 退出 0，订单经 `Reserve → Hold` 写入，商品目录只读 |
| `pr good → bad` | 退出 1，每份 PR 新增 1 条 `OWNER_WRITE`，定位局部别名上的真实写入 |
| `pr bad → fixed` | 退出 0，原违规 ID 进入修复集合 |
| `check unknown` | 退出 1，`UNCERTAIN`。覆盖动态索引、反射式成员、可写视图、向其他函数传递 map |
| `check hidden` | 退出 1，订单改用内部 `Hold` 触发 `PRIVATE_ENTRY` |
| `pr bad → relaxed` | 只改规则，候选违规为零。原违规仍以相同 ID 保留，退出 1 并标记独立审批 |
| `pr good → review` | 代码合规但规则有变化，退出 3，须审批 |
| `route`、`map` | 将三种外部工具路径设为不存在，仍可导航并重绘字节一致的模型和页面 |

表中各语言链接是完整 Git 历史。列号从 1 开始，按 UTF-16 代码单元计算。每种语言的全读为 4 份源码，导航返回 2 份源码片段。

| 语言 | 越权写入位置 | 未知位置 | 全读 / 导航 Token |
| --- | --- | --- | ---: |
| [TypeScript](evidence/typescript.bundle) | checkout.ts:6:3 | 6:3 | 198 / 112 |
| [JavaScript](evidence/javascript.bundle) | checkout.js:6:3 | 6:3 | 191 / 108 |
| [Python](evidence/python.bundle) | checkout.py:7:5 | 6:13 | 180 / 118 |
| [Java](evidence/java.bundle) | Checkout.java:8:9 | 7:9 | 244 / 117 |
| [Go](evidence/go.bundle) | checkout.go:8:2 | 7:10 | 170 / 111 |

从 Git 历史复验时，下面两条 `pr` 命令均应以 1 退出并生成可打开的对照页面。

```sh
git clone -q -b main docs/gate/evidence/python.bundle output/python-history
node compiler/cli.mjs pr --root output/python-history --base good --head bad --out output/python-direct
node compiler/cli.mjs pr --root output/python-history --base bad --head relaxed --out output/python-loosened
```

## 混合仓库

[示例源码](../../examples/polyglot/mixed/src) · [规则](../../examples/polyglot/mixed/invaria.json) · [Git 历史](evidence/mixed.bundle) · [机器记录](evidence/mixed-report.json) · [源码下钻截图](evidence/mixed-source.png)

一次编译覆盖 12 个文件、6 个模块。4 个内部调用均被折叠，8 条跨模块关系连接订单、各自的库存负责人和账本。`checkout.ts` 到 `web.js` 是 TypeChecker 绑定的真实调用。Go 的 `Reserve` 与 JavaScript 同名，调用方和写入目标各自独立。模拟 PR 在四个订单文件分别直写库存，地图聚合出 1 条红色关系，保留 4 个诊断和 4 份实际差异。选择任一诊断可打开对应源码行。

| 导航命令中的实体与入口 | 命中的定义 | Token | 较完整源码减少 |
| --- | --- | ---: | ---: |
| [stock Reserve](evidence/mixed-stock.txt) | inventory/web.js | 108 | 82.3% |
| [boxes Reserve](evidence/mixed-boxes.txt) | packing/supply.go | 116 | 81.0% |
| [quarantine Receive](evidence/mixed-quarantine.txt) | returns/intake.py | 142 | 76.8% |
| [shelf Sell](evidence/mixed-shelf.txt) | stores/Register.java | 134 | 78.1% |

同一提交全读 12 个文件共 611 Token，每次导航展示其中 2 个文件的片段，减少 83.3% 的文件正文。使用本地 `gpt-tokenizer` 的 `o200k_base`，全读按路径排序拼接文件名与源码，导航统计整段 CLI 输出，包含约束和位置。测量的是送入 Agent 的文本。编译仍需扫描全量源码，读取器也会在本机加载模型。

[五语测试](../../compiler/test/polyglot.mjs) 与 [混合测试](../../compiler/test/mixed.mjs) 共 52 组命令。各自另起进程，在 `unshare -Urn` 中断网重跑。标准输出、空错误流、退出码和构建产物的 SHA-256 均一致。另有 14 组原始 TS 验收，见 [原始纵切](acceptance.md)。含新增语言在内的 [21 份 Git 历史](evidence/bundle-replay.txt) 另行克隆后重跑 40 次 PR 对比，结果一致。Chromium 离线完成 14 项多语言浏览器检查，无页面错误或网络请求。

本地 [CI 对抗测试](../../compiler/test/ci-multi.mjs) 同时替换候选提交的 Python、Java、Go 前端与复用代码。检查仍使用基线工具，候选放宽规则不能消除直写证据。多项目门禁优先阻断违规，其余项目只要有一份改动规则就要求独立审批。GitHub 远端的保护分支、审核人与 Environment 仍需管理员配置。

![混合仓库全景](evidence/mixed-map.png)

![订单直接写入四本账的 PR 对照](evidence/mixed-pr.png)
