
# 库存写入所有权验收 · 0.6.0

[机器记录和项目状态](evidence/run.json) · [运行说明](interop.md) · [生产接入](production.md) · [能力对照](comparison.md) · [证据索引](evidence/README.md)

## 两次扣减与两套构建

同一订单重试，正常库存依次为 12、9、9，错误实现为 12、9、6。修改辅助函数也能触发失败。独立签名只对指定输入有效。更改验证脚本须单独审批，删除约束无法抹去基线判定。

[订单历史](evidence/contracts-report.json) · [重试违规](evidence/contract-retry.png) · [原生构建](evidence/contracts-native-report.json) · [快速构建实测](evidence/contract-fast.png) · [测评看板](evidence/eval.png) · [逐项预期与实测](evidence/eval.json)

## 如何检查四类边界

以 [Java 反射候选](evidence/dispatch-options.png) 为例。地图在 `Checkout.java:9:26` 显示无法静态确定的目标，点开可分别查看公开方法和未公开方法。真实执行同一负数请求，前者保留 9 件，后者变成 11 件。门禁继续阻断，模型里没有伪造调用边。

[条件构建与宏](evidence/native-pr.png)的违规只在 `fast` 出现。`default` 的库存为 9，`fast` 为 8。仅删去 `fast` 的 PR [仍被拦截](evidence/native-policy.png)。[跨框架写入](evidence/orm-pr.png)由 Kysely 执行，目标与 SQLAlchemy 声明的库存表相同。[四语言共享账本](evidence/jdbc-pr.png)中，Java 报表第 12 行执行的写入在第 10 行准备。详见[复现步骤、支持范围与限制](boundaries.md)。

[JVM 方法句柄](boundaries.md#java-方法与字段句柄)的 76 个方法与上面的 Java 历史分开计量。额外对同一段代码注入两种接收者，[查看 11 件和 9 件的差异](evidence/eval-jvm.png)。`npm run eval:check` 会从同一份 Java 源码重新分析并验证 79 组真实执行。

[跨模块回调表](production.md#回调地址也受入口约束)验证只读私有方法、写入方法与公开入口。16 个二进制和 4 笔 Git 对比单独计量。

[多语言程序实测](evidence/language-runtime.json)覆盖 92 个固定程序。32 个通过，34 个确认违规，26 个只要求复核。[C 回调表](evidence/eval-program.png)同时有明确的私有地址违规和未决分派，只计为一个违规程序。运行时读槽位剩 9 件，写槽位剩 11 件。另一个 [Java 方法句柄](evidence/language-runtime.txt)因签名不匹配没有执行，保留 12 件。静态门禁继续要求复核。

[C++ 生命周期与闭包](cpp-lifetimes.md)对 94 个程序分别编译和实跑。32 个正常放行，32 个确认调用私有入口，30 个阻断待复核。[22 个捕获、复制与移动案例](evidence/cpp-copy-delta.json)中 13 个触发隐式写入。[28 个闭包及常量分支对照](evidence/cpp-lambda-delta.json)覆盖了旧版 7 个漏放与 6 个误拦。[查看析构时的库存变化](evidence/eval-cpp.png)

[TypeScript、JavaScript 成对执行](ts-dispatch.md)在 112 对样本中，150 项确认调用未授权入口或直接改写，40 项需复核，34 项正常通过。[24 对声明和赋值解构](evidence/ts-patterns-comparison.json)覆盖了旧版 26 次漏放与 2 次误拦。[30 对形参解构](evidence/ts-params-comparison.json)中，旧版会放行 48 项越界，新版确认 38 项并阻断另外 10 项复核，12 项普通对象操作仍通过。[原 164 项](evidence/ts-params-delta.json)的源码摘要和诊断均未变化。

[C# 委托与反射](csharp-dispatch.md)用 Mono 6.12.0.199 重放 60 个方法共 240 次调用，13 个确认越过公开入口。[切换方法后的结果](evidence/eval-csharp.png)

[Go 接口方法](boundaries.md#go-方法表达式和反射)用两个接收者重放 38 个独立方法。静态不确定时保留多种可能和实际执行结果。[查看反射位置](evidence/eval-go.png)

Java 源文件合计不超过 256 KiB 时，单次源码启动优先限制 HotSpot 分层编译。只有虚拟机明确拒绝该选项才使用普通启动参数重试。解析器错误、超时、输出损坏仍然报告失败。运行 `python3 -I compiler/test/java-startup.py` 在相同输入上比较两组启动选项，同时检查两份事实逐字节一致。[四组实测](evidence/java-startup.json)包括 1,000 个额外订单调用方。这个大样本两次均值由 2,177.5 毫秒降至 1,553 毫秒。计时只用于比较，门禁仍要求两组配置提取的事实逐字节相同。

## 怎样核对一次拦截

源码仓用 Node.js 24.22.3 完成主验收后，运行 `node scripts/review/build.mjs` 生成 `output/Invaria-review.html`。同一页提供六种门禁状态、项目地图、测评看板和[导航实测](evidence/review-stats.png)。[桌面](evidence/review-pr.png)和[手机](evidence/review-mobile.png)使用原始报告。额外的[浏览器复验](evidence/review.json)在内存提供的测试地址和无域名文档中执行，确认八份导出文件与原件完全一致。当前环境的 Chromium 管理策略不允许直接打开 `file://`，没有实测该协议。

一次从 `9ade78a` 冷重建时，测评页的 `page.goto` 达到 5 秒超时，该轮未计为通过。评测页和地图现在给文档加载单独设置 30 秒上限，界面操作仍分别限时 5 秒和 4 秒。[断网延迟对照](evidence/navigation-budget.json)在内存中延迟 6 秒交付实际测评页，先复现旧上限失败，再核对新设置下的 1,520 条记录、回滚链接刷新后仅显示目标条目、重置结果和缺失按钮的超时。独立的 `setContent` 样例用延迟 5 秒的样式表验证地图测试的加载预算。这个对照没有测出历史延迟的根因。用 Git 源码仓里的 `scripts/releases/0.6.0/navigation-budget.mjs` 可重放。

随后从 `ee36d9d` 冷重建时，手机视口切换嵌套地图的等待在 15 秒超时，这轮也没有计为通过。审阅页现在用原生或预分配的缓冲区解码，准备好内容后再挂载子页。自动验收直接访问已加载的外层文档，避免每次操作都让浏览器重新传递约 1,175 万字符的 `srcdoc`。页面就绪、仓库选择和内层渲染共用 30 秒，普通操作仍限时 15 秒。[慢加载对照](../../scripts/review/README.md#慢加载和连续切页)验证延迟、连续切页及兼容解码，不能据此断定历史超时的唯一原因。

[只有规则变化的 PR](evidence/policy-effects.png)把订单和门店目录都移入库存中心。候选规则会少报 1 条诊断，门禁仍保留原越权写入。点击该条提示能定位到第 9 行。[手机视图](evidence/policy-effects-mobile.png)也逐项列出原归属和新归属。

[规则对照分页](evidence/policy-pagination.json)对四个 PR 模型执行 20 组查询，每轮在 CLI 和真实 MCP 客户端各调用 116 次，按页对齐结果、退出码和审批位。包括构建切换、候选无效、候选专属实体和越界回跳。313 项变更中保留 256 项，明确显示省略 57 项。重复两轮的记录逐字节一致。

在离线包里打开 `Invaria-16.html`，先看包含 13 类库存的仓库，再切换到 Go → Rust → C++ → C。正常场景中，订单通过公开入口 `Reserve` 扣减库存。切到绕写 PR 后，选中违规项可以定位到 `src/orders/checkout.go` 第 11 行第 2 列。切到未知操作，取元素地址位于第 11 行第 8 列。修复场景保留先前诊断和差异，方便复核。

[Go 调用链](evidence/cgo-abi.png) · [Go 的 PR 证据](evidence/cgo-pr.png) · [C# 与 Python 共用动态库](evidence/hybrid-path.png) · [绕过入口](evidence/hybrid-pr.png) · [移动端](evidence/path-mobile.png) · [Agent 导航](evidence/showcase-route.png) · [只取源码位置](evidence/showcase-locations.png)

![库存全景与入口](evidence/showcase.png)

## 门禁结果

16 个单语言仓库和 10 个集成仓库使用**逐字节相同**的 `invaria.json`。每个项目从空索引构建 Git 提交。另有 TypeScript 商店、五语混合仓库和包含 13 个库存实体的十六语仓库。还收录了三组动态行为 PR 和两组签名契约历史。34 个仓库均可通过 [Git 包](evidence/)克隆。

| 单规则项目的场景 | 退出码 | 26 个项目共同预期 |
| --- | ---: | --- |
| 正常调用 | 0 | 经公开入口写入 |
| 订单或商品目录绕行 | 1 | 业务违规，给出文件、行、列与定位证据 |
| 修复 | 0 | 恢复合规，PR 中保留已修复项 |
| 静态未知 | 1 | 阻断复核，区别于已证实的直写 |
| 只放宽规则，保留违规代码 | 1 | 基线诊断继续生效，另列审批要求 |
| 代码合规，仅改策略 | 3 | 需要独立审批，不能从命令行自行放行 |

前 22 个项目另测调用非公开入口，均以 1 退出。新增 4 个仓库分别检验条件构建、反射、跨框架绑定和四语言共用账本，未确定目标的情况也会阻断。

[动态边界报告](evidence/boundary-report.json) · [五语报告](evidence/multi-report.json) · [扩展报告](evidence/extended-report.json) · [TypeScript 商店](evidence/report.json) · [五语混合](evidence/mixed-report.json) · [十六语混合](evidence/warehouse-report.json)

- 在隔离网络命名空间中完成 319 对 CLI 验证，覆盖 220 份场景，68 通过、124 阻断、28 待审批。额外 9 份边界报告一并校验，共核对 1,374 份报告文件，229 个 SARIF 文件通过 [OASIS 2.1.0 格式](https://raw.githubusercontent.com/oasis-tcs/sarif-spec/main/sarif-2.1/schema/sarif-schema-2.1.0.json)的 Draft 4 校验。校验用的 schema 摘要见[运行记录](evidence/run.json)。格式校验没有向任何代码托管平台上传报告。
- 用安装后的 CLI 对 [60 个形参解构案例](evidence/release-ts-params-summary.json)实跑 68 次 `check`、68 次 `pr`、136 次带清单摘要的 `verify`。错误摘要两次均被拒绝，重新安装的 32 份重合清单逐字节相同。
- [Git 对象核验](../../compiler/test/git_history.py)从 34 份归档还原 215 个带标签的源码快照，核对 220 个模型及其中 131 个 PR。对照了 1,390 份源码、5,089 个事实位置、167 个诊断与佐证位置和 57 个基线修复位置。按原文件逐段还原 107 个源码差异块、53 个策略差异块、2 个构建参数差异块和 1 个测试差异块。21 份验证输入中，18 份含可核对的观测，另 3 份缺失或无效。独立[负向测试](evidence/history-test.txt)逐项改坏 8 份模型，均被检出。
- [独立复验](evidence/bundle-replay.txt)在 34 份新克隆中执行 81 次检查和 PR 比较，每次退出码、标准输出和六份产物逐字节一致。[工作流演练](evidence/workflow.txt)覆盖 28 个真实目录，另外六个仓库由测试动态生成或单独验证。基线对过期测评会拒绝放行。第二轮同时改动工具、规则和十处业务代码，十处绕写都被可信基线拦住。[独立业务仓演练](evidence/consumer-workflow.txt)覆盖 6 笔双亲合并，并检查未固定版本、合并父提交与审批结果。两个工作流均由 `actionlint` 做静态检查。GitHub 托管任务、分支规则和审批人需要部署方配置，未在远程仓库验证。
- [主验收](evidence/checks.txt)包含 7 组 Node 测试，分别为 139、5、13、54、58、633、8 项，合计 910 项，无失败和跳过。[多语言运行时测试](evidence/runtime-extended.txt)另执行 67 项，包括编译链接的多语言动态库和负数请求。[MCP](evidence/mcp.txt)通过 8 项官方 SDK 客户端测试。[源码仓的完整回归](evidence/regression.txt)通过 572 项，历史本地服务测试只启用回环接口。各命令有重复测试，测评结果也单独计量，不能相加。
- 对历史 SQLite 读取器做了[两种 UID 的对照](evidence/wal-comparison.txt)。在映射为 root 的隔离环境里，读库改变 WAL 的 ctime，旧读取器拒绝继续。WAL 字节和主库签名均相同。0.4.0 当时用普通用户在独立网络命名空间中重跑 465 项全部通过。未放宽旧读取器保护。该历史组件不在编译器发行包内。
- [运行环境](evidence/doctor.json)记录 18 项适配器探测和版本。[独立安装](evidence/install.txt)在新目录、空 npm 缓存中离线完成。CLI 通过 [15 个前端](evidence/languages.json)的全部 18 项探测，重放十六语 Git 仓库的违规 PR 与修复。两次退出码、标准输出与六份报告均和源码版逐字节一致。负向测试分别损坏临时安装中的宏模块和 SQLite C 头文件，`doctor` 报告摘要不符并退出 2。CLI 命令行和完整离线包的依赖范围见[安装说明](cli.md)。[解压复验](evidence/distribution-smoke.txt)使用同一版 CLI 的预打包，核对离线阅读器、地图、MCP、测评过期检测与安装。最终交付的整包摘要在随附清单中单列。
- Chromium 离线执行 118 组浏览器断言，覆盖全景、PR、源码行、解说过期、手机视口、跨页筛选和键盘操作。逐个渲染 220 个场景并比对内嵌模型的完整摘要。受环境对本地文件导航的限制，浏览器直接加载生成的 HTML 字节，未使用远程服务器，记录中没有外部请求或页面异常。[原始商店](evidence/browser.json) · [混合仓库](evidence/multi-browser.json) · [扩展](evidence/extended-browser.json) · [大图和长行](evidence/production-browser.json) · [分派、宏和框架](evidence/boundary-browser.json) · [合集](evidence/showcase-browser.json)
- [三笔补充 PR](boundaries.md#重放三笔补充-pr)单独验证宏内分派、外部查询和通过反射选择的方法，共 12 对离线命令，已计入总数。桌面端和手机端核对源码跳转、候选位置和已确认的读取。[重放记录](evidence/focused.txt)
- 商店基线的六段业务解说均可用。直接改动后，订单、支付、库存、台账四段过期，隐藏旧内容。门店和商品目录两段继续显示。PR 随附的解说无法替换受信说明。记录见 [notes](evidence/report.json) 和[源码定位截图](evidence/source.png)。

## Agent 和性能

以 `gpt-tokenizer@3.4.0` 的 `o200k_base` 统计。全读计入相对路径与全量源码，导航计入 CLI 完整文本和实际展示片段的文件数。统计衡量发给 Agent 的上下文，未计入内部分析、模型反序列化、用户问题、工具清单或后续追加查询。

| 样本与任务 | 全读的文件数 / Token | 导航的文件数 / Token |
| --- | ---: | ---: |
| [TypeScript 商店预留](evidence/route.txt) | 12 / 1,452 | 3 / 189 |
| [16 语仓库批发预留](evidence/warehouse-bulk.txt) | 50 / 2,663 | 3 / 148 |
| [C# 经原生库扣减](evidence/hybrid-navigation.json) | 8 / 481 | 4 / 185，纯定位 98 |
| [Go 经原生库扣减](evidence/cgo-route.txt) | 7 / 356 | 4 / 179 |
| [SQLite 共享库存](evidence/sqlite-route.txt) | 4 / 268 | 2 / 156 |
| [多套构建与宏](evidence/native-route.txt) | 7 / 592 | 4 / 244，纯定位 145 |
| [Java 反射](evidence/dispatch-route.txt) | 6 / 358 | 2 / 171，纯定位 101 |
| [SQLAlchemy 与 Kysely](evidence/sqlalchemy-route.txt) | 5 / 488 | 2 / 136，纯定位 79 |
| [四语言共享账本](evidence/jdbc-route.txt) | 6 / 761 | 2 / 143，纯定位 95 |
| [合成的大量调用方](evidence/scale.json) | 31 / 37,758 | 2 / 142 |
| [合成的文件数上限样本](evidence/capacity.json) | 9,998 / 329,000 | 2 / 134 |

[重复回调实测](evidence/callback-cost.json)将 Tree-sitter C 的固定版本中的三个源文件作为独立模块，与 C 库存样例一起分析。每页 8 条，逐页读取 289 项诊断共 37 页、20,168 个 CLI 输出 Token。使用 `findings --group-callbacks` 后，三组回调加一条独立诊断共一页、466 个 Token，初次查看减少 97.7%。未缩进 JSON 的对应数值为 12,925 和 294。用 `--related ID` 完整展开一遍核对了所有 ID，判定仍为阻断。初筛成本未计后续展开。用 `npm run test:holdouts -- --measure` 复现。

合成样本的 1,445 个调用点中，1,333 个内部调用折叠进模块，占 92.25%。112 个外部调用合并为 30 条关系。原始商店的内部调用占 13/21，十六语仓库占 13/26。折叠率由实际结构决定，没有为达到目标隐藏外部关系。[全景截图](evidence/branches.png) · [移动端](evidence/branches-mobile.png)

另建一个 Git 仓库，包含 9,998 个 TypeScript 源文件和两份配置。命令行检查、反向影响末页、指定调用者路由、PR 阻断与产物核验均符合预期。入口的 [9,995 个外部调用](evidence/capacity.png)按 8 项分页，按文件名和行号能[直接查到最后生成的调用者](evidence/capacity-filter.png)。将其改为直接清空库存，地图与命令行定位到 [branch09993.ts 第 3 行第 33 列](evidence/capacity-pr.png)。再加一个文件后，磁盘和 Git 两种途径均退出 2，没有发布截断结果。该次正式命令及 Git 辅助进程的单进程峰值为 707,084 KiB，未计浏览器。此样本以短文件为主，不能代表所有 64 MiB 以内的仓库。[原始记录](evidence/capacity.txt)

[性能记录](evidence/benchmark.json)在同一台 Linux x64 主机上交叉执行两次全量和两次增量 PR。下文每组先列全量，再列增量的平均毫秒数。只改动 Python 文件时，50 文件仓库为 6,150 / 2,951，增加 1,200 个 TypeScript 调用方后为 6,013 / 3,535。分别复用 47 和 1,247 个文件的事实，两种方式产出的模型逐字节相同。多套原生构建为 1,706 / 1,055，Java 为 2,829 / 2,555，SQLAlchemy 与 Kysely 为 394 / 277，四语言共享账本为 3,620 / 3,585。Java 样本没有可以复用的语言组。各项仅测两次，耗时受冷启动和主机负载影响。增量复用限于同一次 PR 计算。

历史内存对照中，24 个 C++ 翻译单元在保留 23 个相同调用和相同事实摘要的前提下，流式处理前两次进程峰值为 [334,412](evidence/rss-before.json) / [334,216](evidence/rss-before2.json) KiB，改后为 [71,488](evidence/rss-after.json) / [71,636](evidence/rss-after2.json) KiB。[后续重测](evidence/benchmark.txt)记录了运行波动。两次测量仅供比较，无普适时延或内存保证。

[换行压力测试](../../compiler/test/lines.mjs)单独测量语言无关的事实位置校验和导航。12 MiB 源码包含 12,582,908 行，只在最后一行声明符号。源码和事实摘要相同。默认参数下，采用稀疏索引前后 Node 进程峰值分别为 [500,844 KiB](evidence/rss-lines-before.json) 和 [65,976 KiB](evidence/rss-lines-after.json)。[限制 V8 老生代为 96 MiB](evidence/rss-lines-96.json)也能正确返回末行并拒绝越界定位。该实验使用模拟适配器隔离测量公共层，语言解析和生成地图另需内存。

### 大量引用的分页与 Token

在同一份[生成式 TypeScript 仓库](../../compiler/test/navigation-scale.mjs)中，164 个文件全读用 143,878 Token，指定调用者后的纯位置路径指向 2 个文件、85 Token，单条引用回复 JSON 为 102 Token。两种回复各解决一个问题，均未计请求、工具清单或后续读源码成本。运行 `node compiler/test/navigation-scale.mjs` 可以复测。

同一 Node 24.22.3 进程预热后，每次完整读取 20,001 个引用，逐项检查 667 页。[旧查询实现](evidence/navigation-base.json)取自 [ad9058a](https://github.com/Hubujiu/Invaria/commit/ad9058a)，三轮耗时 2,585、2,407、4,630 毫秒。[稀疏分页](evidence/navigation-new.json)为 44、76、23 毫秒。两组在共享主机并行负载下分别测量，只作观察。[六份模型的交叉验证](evidence/navigation-parity.json)覆盖七个构建视图，7,152 次引用查询和 14 次路由与旧版一致。238 次全文检索和 238 次查找均与无索引时一致。42 次追踪在去掉新增的数据库、动态库和方法标识后，与原路径一致。

## MCP 调用成本

用[官方 SDK 客户端实测](../../integrations/mcp/measure.mjs)同一目标。默认 12 个工具的清单和服务说明分别为 1,878 和 53 Token，`--compact` 单工具分别为 188 和 21。表中“精简首次”按已知实体和入口计入工具清单、服务说明、请求对象及带源码的返回文本。其余三列响应只计客户端收到的 `content[0].text`。基准为路径加源码。均按单个字段或序列化对象分词，不计 SDK 传输封装、客户端提示词、用户问题或后续询问。[逐项原始数据](evidence/mcp-tokens.json)

| 项目 | 全读 | 默认 JSON 响应 | 精简响应 | 精简仅位置 | 精简首次 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 十六语仓库 | 2,663 | 245 | 148 | 74 | 376 |
| TypeScript 商店 | 1,452 | 280 | 189 | 80 | 416 |
| C# 调用原生库 | 481 | 316 | 185 | 98 | 420 |
| Go 调用原生库 | 356 | 313 | 179 | 86 | 406 |
| 共享 SQLite | 268 | 257 | 156 | 72 | 383 |
| TypeScript 最小样例 | 198 | 196 | 112 | 71 | 339 |
| 多套构建，未指定配置 | 592 | 471 | 244 | 145 | 484 |
| 多套构建，指定 `fast` | 592 | 471 | 244 | 145 | 488 |
| Java 反射 | 358 | 294 | 171 | 101 | 398 |
| SQLAlchemy 与 Kysely | 488 | 237 | 136 | 79 | 363 |
| 四语言共享账本 | 761 | 269 | 143 | 95 | 370 |

多套构建的工具描述还包含可选配置枚举。这个例子中默认工具清单为 2,035 Token，精简清单为 201，服务说明长度不变。指定 `fast` 的请求多 4 Token。切换配置后，返回片段指向相应的 Rust 宏定义。计量记录对十份输入模型分别登记 SHA-256，发行前会重新比对。

在小样本上，首次引入工具的总成本可能超过一次性全读。多次复用工具清单时，单次查询的主要成本是请求和返回文本。未知实体可先列出实体和入口，这会另用一次请求。协议测试还核对了跨页的 13 个实体、调用者选择、仅位置模式、过期拒绝与两种规则审批状态。

## 外部样本和实际执行

<!-- invaria:eval -->

[13 组数据库测试](boundaries.md#数据库框架实测)共 618 例。488 次写入尝试中，316 次精确定位，172 次要求复核。130 个未写库存的场景中，127 个通过，3 个要求复核。

<!-- /invaria:eval -->

- [25 组运行时验证](evidence/language-runtime.txt)执行 92 个程序变体，覆盖动态调用、配置切换、反射及回调。
- [逐组重放](evidence/database-live.txt)核对了 13 套独立运行记录。数据库保守误报出现在无法确认实现的注入客户端，分别只编译查询、未消费惰性查询及运行时才选中读取方法。直接初始化的 Knex 客户端另有 [51 项原生驱动复核](evidence/knex-native.json)。[Knex 和 Drizzle 的原生驱动记录](evidence/drivers-native.txt)单独复核，不重复计入总数。还验证了 7 条异步业务路径和[16 种语言的外部调用重放](evidence/client-replay.json)，其中两条还在[单独的外部客户端测试](evidence/opaque-runtime.json)中访问同一个 SQLite 文件。
- [补充事务实验](evidence/sqlite-process.json)让两种 SQLite 驱动在两个进程中访问同一文件。默认日志与 WAL 各两轮，每套合计 288 笔请求。两套详细重放都得到 152 笔成功、136 笔库存不足，8 个库余量均为 0。逐行事件、回滚、锁冲突、双端与重开后的完整性均通过。早期探索在同一进程混载两套 SQLite 时出现过 `disk I/O error`，根因未确认。这组分进程实验不覆盖混载。
- [同进程对照](evidence/sqlite-drivers.json)另跑两轮，每轮新建 20 个临时库。8 组取锁中，同驱动 4 组均阻止第二个写者，两套 SQLite 混用的 4 组均未阻止。12 组回滚日志实验中，混合驱动重叠更新的 4 组都在 A 提交前丢失了回滚日志，A 提交时报 [5898](https://www.sqlite.org/rescode.html#ioerr_delete_noent)。其中 B 已回滚且 A 报错时库存仍从 3 变到 2。早期事件只留下通用错误文本，无法确认是同一错误码。两类补充实验均未计入 618 例。见[部署建议](production.md#sqlite-连接与写锁)。
- Django 和共享 SQLite 的两组真实事务各并发 8 个工作线程、32 个请求，库存 12，成功 12 次，余量 0。负数绕行、直接置零与未知操作分开记录。[Django](evidence/django-runtime.txt) · [SQLite](evidence/sqlite-runtime.txt)
- [Saleor](evidence/saleor.json)三个固定版本的源文件产生 15 条库存写事实，测试逐点核对其中六处数据库操作。部分依赖缺失和动态行为留下 162 项未解析。[原生代码](evidence/native-holdouts.json)中，zlib 的 28 个文件识别出 348 次调用、7 条跨 ABI 调用和 10 处函数地址引用，加入受审 Linux 参数后仍有 57 项未解析。未在这些上游项目宣称全部合规或存在违规。
- AEL 和 Codebase Memory 的版本、命令、原始结果和限制见[真实对照](comparison.md)。主要实测集中于库存所有权，其他架构约束、通用语言完备性和任意动态分派均不在本次结论内。

## 复验命令

先按[安装说明](interop.md#运行与复验)准备分析器。若要从源码运行下列全部测试，断网前还需[安装 Drizzle 依赖并下载固定的运行资产](release.md#准备依赖)，按[原生工具清单](release.md#接收方复验)和[多语言运行环境](release.md#从发行包重放所有语言)准备工具链。[`test:rust:targets`](../../compiler/test/rust-targets.mjs#L10-L12) 要求 `PATH` 中的 `rustc` 为 1.85.1。仅静态检查 Rust 源码无需安装 Rust 工具链。

以下命令从可信项目根目录运行。`unshare -Ucn` 用于 Linux 网络隔离，需宿主启用用户命名空间。可在隔离容器内使用同等设置。受限主机可按[单独重放说明](contracts.md#用库存案例重放)验证普通重复性。`verify:all` 和发行审核仍要求实际隔离。

```sh
unshare -Ucn npm run verify:all
unshare -Ucn npm run test:reports
unshare -Ucn python3 -I compiler/test/git-history-test.py
unshare -Ucn npm run test:workflow
unshare -Ucn npm run test:consumer
unshare -Ucn npm run test:bundles
unshare -Ucn npm run test:mcp
unshare -Ucn npm run test:mcp:tokens
unshare -Ucn npm run test:runtime
unshare -Ucn npm run test:focused
unshare -Ucn npm run test:runtime:boundaries
unshare -Ucn npm run test:runtime:clients
unshare -Ucn npm run test:orm
unshare -Ucn npm run test:rusqlite
unshare -Ucn npm run test:db:reports -- --live
unshare -Ucn npm run test:django
unshare -Ucn npm run test:holdouts -- --measure
unshare -Ucn npm run test:rust:targets
unshare -Ucn npm run test:capacity
unshare -Ucn npm run benchmark
```

`test:reports` 内置哈希、场景、图和结果一致性检查。要额外复验 SARIF，准备 `jsonschema` 与上述官方 schema，运行 `python3 -I compiler/test/reports.py --sarif-schema /path/to/sarif-schema-2.1.0.json`。`--record` 专供维护者在确认可信输出后刷新证据，会替换现有记录。[离线发行物](release.md)的复验从包含项目源码的工作目录执行 `unshare -Ucn bash compiler/test/distribution.sh /path/to/releases --full`，参数目录应包含校验清单和四件发行物。

## 上线前的独立核对

Git 源码仓的 `scripts/releases/0.6.0/cartons/` 含另一个从空目录创建的仓库。Python 工单经 Rust 的 `RequestCartons` 进入 C++ 换算箱数，再由 C 扣减库存。实际从 49 件发出 2 箱共 12 件。直接或借可写别名再多扣 1 件都剩 36 件。前者报告 `OWNER_WRITE`，后者在 `memoryview` 暴露绑定处报告 `UNCERTAIN`。源码、离线安装的 CLI、解压发行包各独立检查六个提交两次，分别比较退出码、输出和六份报告摘要。单独执行这个补充验收，不和固定测评相加。

新增的 20 组 GitHub 配置检查回归已纳入 `npm test`。可以在可信 Git 源码仓运行 `node --test tests/github-*.test.mjs`。离线测试使用模拟的 GitHub CLI，验证规则集与经典保护字段差异、检查来源绑定、审批人、禁止自审、权限不足、分页和输出脱敏。它们不证明某个远端仓库已经启用保护。使用[只读命令与真实测试 PR](consumer.md)验证部署。

## 在新克隆和带历史样本的目录中重跑

源码仓中的 `npm test` 同时覆盖编译器和历史工作台。它需要上文的编译器依赖，历史解析器另需安装了 `skills/invaria-flow/requirements-universal.txt` 的 CPython 3.12，将 `INVARIA_TEST_PYTHON` 和 `INVARIA_UNIVERSAL_PYTHON` 都指向该解释器，`INVARIA_GO` 指向 Go SDK 中的 `go`。本地服务测试用回环接口。完整离线发行包中同名的 `npm test` 只运行编译器核心测试。

- [新克隆](evidence/regression-clean.txt)没有 Orbit Shop 工作目录、Saleor 历史和外部 HTTP 样本。572 项中 560 项通过，12 项因缺少外部样本跳过，零失败。锁与事务的行号、摘要检查复用随仓提供的两份 Saleor 源码归档，Orbit Shop 回归从本地 Git 包临时检出指定提交并核对指纹。
- [完整样本](evidence/regression.txt)通过 572 项，零失败、零跳过。增加的 12 项中，6 项直接核对 Saleor 固定提交、历史差异和源位置，另 6 项对照外部 HTTP 源码。两轮均在只保留回环接口的网络隔离环境下执行。
- 最初在 `e190af7` 从空目录运行时有四项失败。三项只读取了精简索引，另一项在加载时依赖本地 Orbit Shop 目录，导致该测试文件的三条用例只记为一次加载失败。修复后沿用原断言，错误版本、内容冲突和源码缺失仍会使测试失败。

若要重跑全部 572 项，在可信工具仓根目录执行 `node scripts/restore-demo.mjs --saleor` 准备历史示例。首次准备 Saleor 会访问 GitHub，已有固定副本时脚本保留该目录。按 `model/interface-cases.json` 的版本、文件相对路径和摘要，在 `output/holdouts/` 或 `INVARIA_HTTP_COPIES` 指定的目录中放置 `mdn-library`、`node-cloud`、`go-cloud`、`go-wiki`、`go-outyet`、`fastapi` 六组源码共 22 份文件。无需安装或执行这些外部项目。准备好后再断网运行 `npm test`，同时核对 `fail` 和 `skipped`。复验现行库存编译器与地图使用 `npm run verify:all`，无需这些历史项目。
