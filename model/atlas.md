# 从代码读懂一项功能和一次变更

打开 [多仓库图纸](../atlas.html)。默认项目是夜场票务。上方切换项目与版本。图纸是一个离线 HTML，包含选定的代码片段，可用现代浏览器直接打开。

## 用一次购票看清问题

售票窗口新增了售罄后登记候补的能力。测试确认名单有了新顾客，却没有检查购票人收到的答复。

| 想确认的事 | 从这里看 | 可以核对的证据 |
| --- | --- | --- |
| 哪些模块参与购票 | [功能地图](../atlas.html) | 从购票入口沿已解析的调用关联到订票业务和台账。点模块可反查相关功能。 |
| 为什么顾客没有收到答复 | [购票流程](../atlas.html#flow?f=counter.py%3A%3Apurchase) | 红色虚线指向漏掉的 `WAITING`。灰色 `None` 是 Python 的实际隐式返回。可切回逐项判断的控制流。 |
| PR 改了什么 | [变更前后](../atlas.html#pr) | `booking.py:9` 新增返回值，`counter.py:8` 的原有分流没有相应处理。直接修改与受影响的调用方分开显示。 |
| 分层有什么问题 | [架构检查](../atlas.html#findings) | 窗口绕过业务层读取台账，台账反过来调用窗口。另有一条文件依赖环。 |
| 修复是否充分 | [修复对照](../atlas.html?project=fix#pr) | 变更补上顾客答复，移除反向调用，恢复通过业务层查询。测试也断言答复内容。 |
| 并发反例发生在哪里 | [最后一个座位](../atlas.html?project=seat#model) | 两个请求先后看到空位，随后各自确认。复查版在相同边界内重新检查。 |
| 只改了两行，哪个接口受影响 | [回收站](../atlas.html?project=service#map) · [分拣 PR](../atlas.html?project=service#pr?paths=1) | 收件调用分区，分区调用分类。新分类会给出 `QUARANTINE`，原来的查表缺少这个键。估价和领回分别在另外两个模块，不能凭相同设备编号连出跨服务调用。 |
| 第一层与第二层如何衔接 | [口袋图书馆](../atlas.html?project=library) · [带实测的精读图](../examples/pocket-library/index.html#flow/borrow) | 自动图显示从代码识别的入口。精读图单列由还书触发的候补转借，并给出逐请求的状态对照。 |
| 同名接口会进哪段代码 | [烘焙店的两处 lotCount](../atlas.html?project=graphql#operations?s=lotCount) | 品鉴柜台和归档分别组装接口。点开实现，核对为什么一个返回 12，另一个返回 −1。[十二次请求](../examples/rough-graphql/README.md) 可独立复演。 |
| 预留库存时谁持有锁 | [下单服务](../atlas.html?project=stock#flow?f=Checkout.java%3A%3ACheckout.submit) · [预留库存](../atlas.html?project=stock#flow?f=Stock.java%3A%3AStock.reserve) | `Stock.reserve` 和 `Stock.available` 在同一对象上共用实例监视器。两个库存对象即使商品编号相同，监视器也不同。 |

售票例子的 [项目规则](../examples/ticket-office/policy.json) 明确规定窗口只能通过订票业务访问台账。其他仓库按自己的边界声明。程序只有在调用目标可定位、层归属明确而且规则确实禁止时才报告越层。模块依赖环是文件之间的依赖证据，不能据此推断请求发生递归。函数长短、命名和条件数量不参与架构门禁。可按[架构审查](../skills/invaria-flow/references/architecture.md)核对层级、未覆盖的调用和修复证据。

[借完后排队](../atlas.html?project=library#flow?f=desk.py%3A%3Aborrow&observation=borrow-full)展示一份固定版本的实验。图上保留静态分支，右侧按实际观测顺序列出这次请求的步骤及写入结果。其他仓库可用 [`--observations`](../skills/invaria-flow/references/project.md) 接入同一提交的业务图和回执。

## 分析自己的仓库

需要 CPython 3.12 和 Git。下列命令从 Invaria 的根目录运行。把 `/path/to/repo` 换成待分析的本地仓库。默认工作目录模式会包含本地修改，比较 PR 时读取 Git 中的两个提交对象。比较特定 PR 时使用审查双方确定的基线与目标提交，避免用错分支。

```sh
python -B -X utf8 skills/invaria-flow/scripts/analyze.py /path/to/repo --out output/map
python -B -X utf8 skills/invaria-flow/scripts/analyze.py /path/to/repo --verify output/map
python -B -X utf8 skills/invaria-flow/scripts/analyze.py /path/to/repo --base HEAD~1 --head HEAD --focus-pr --out output/pr
```

先看输出目录的 `index.html`。第一版可以完全由程序生成。有可靠的接口声明时，地图优先显示这些入口，保留其余推导候选。注册处的局部路径可能还会被外层路由改写。动态代理、反射、隐式注册和不支持的语法仍需复核。

| 想达到的效果 | 选择方式 | 需要知道的边界 |
| --- | --- | --- |
| PR 只展开相关部分 | `--focus-pr` | 先在指定范围内做完整的两次分析，再收起无关函数。保留视图外引用和原范围的检查结果。 |
| 优先看一个入口 | `--entry 'src/orders/service.py::checkout'` | 按完整函数 ID 指定，可以重复使用。其他函数仍可追查。 |
| 只分析一个目录 | `--include 'src/orders/*.py'` | 没有读取的调用方、所依赖的模块与测试都可能缺失。确认目录范围后再使用。 |

- **把解释与事实分开。** 从 `labels.template.json` 只摘出需要翻译的函数和模块。保留程序生成的哈希，用 `--labels` 指回这份文件。可读名称和说明可以由人或 agent 补充。控制流、调用目标、行号、返回值和结果分类由程序提取。未核对的描述不要填入。源码变化后需复核失效的注释。
- **把规则和假设写清楚。** `--policy` 传项目分层约束。使用 `--model` 加入绑定真实行号和文件哈希的有限模型。模型反例需要回到实现验证。生成和复核见 [模型文档](../skills/invaria-flow/references/formal.md)。
- **把图纸当成构建产物。** 固定分析范围、版本、解析器、规则和标签。对同一条命令把 `--out` 换为 `--verify`，重新生成并比较。直接编辑 HTML、修改图中事实或改变绑定源码应使检查失败。更新时输出到新目录，保留旧版供对照。哈希用于发现偏移，无法替人证明解释正确。
- **只阻断有依据的变化。** `--fail-on new` 适用于两个版本的比较，`--fail-on all` 也检查现有确定问题与模型反例。候选只作为复核线索。需要对解析缺口另设门槛时加 `--strict`。静态检查不代表程序已经运行或测试已经通过。
- **控制文件流转。** `analysis.json`、图纸和 PR 对照可能含源码、条件、路径及测试内容。默认仅在本地使用。对外提供前先检查分析范围和导出内容。

更多参数、输出协议与语言覆盖见 [分析与证据](../skills/invaria-flow/references/atlas.md)。

## 为什么默认自动选择解析器

先比较错误指认，再比较有条件证明的覆盖和可供复核的定位。相同结论下，优先图更完整且能回到源码的方案。三条路线共享部分判定逻辑，不能当成三份独立证明。

| 七语言样本 | 有条件证明 | 另列候选 | 漏掉 | 可生成控制流图 |
| --- | ---: | ---: | ---: | ---: |
| `native` 模式 | 9 | 0 | 3 | 48 / 57 |
| 通用语法树 | 0 | 12 | 0 | 56 / 57 |
| 自动选择 | 9 | 3 | 0 | 57 / 57 |

选择自动模式，因为它保留了原生路线能证明的 9 处结果，又给出另外 3 处位置，且能画出全部 57 个已标注函数的控制流。自动模式在这组样本的 21 个反例上未误报。缺少可选解析器时具体覆盖会下降。[分支评测](atlas-benchmark.md) 给出定位和证明分数及分母。

[语法迁移复测](atlas-tree-sitter.md) 另用 JDK 语法树、五份 Java 盲样和跨语言变形样本核对声明、调用和分支。Java 的 `native` 模式保留声明索引，`auto` 与 `universal` 还提供控制流图，三者现在都使用 Tree-sitter Java 语法。

[接口复测](interface-benchmark.md) 另用 7 个上游项目的 26 份源码，逐一核对 59 个注册位置和 35 个非路由对照。装饰器、返回闭包的工厂和中间件链各自计分。这里衡量源码定位能力，无法据此估算生产项目的整体准确率。

[回收站估价](../atlas.html?project=service#flow?f=charges%2Fapi.ts%3A%3Aquote)里，负数输入走显式 400 分支，正常估价会把金额写入 JSON。[领回](../atlas.html?project=service#flow?f=pickup%2Fapi.go%3A%3Arelease)把另一个函数的结果传给 `WriteHeader`。图纸在调用行保留这个表达式，不猜固定状态码。浏览器实际收到的状态和内容仍需运行证据。

## 一次真实的订单金额变更

[Saleor #20058](https://github.com/saleor/saleor/pull/20058) 修复折前总额遗漏运费税的问题。在完整 Invaria 开发目录还原 Saleor 后运行。轻量包未包含 Saleor 源码，已有仓库且包含这两个提交时可自行指定其路径。

```sh
python -B -X utf8 skills/invaria-flow/scripts/analyze.py output/sources/saleor --base da46ac5af72c1e3c46b9297ab0b5a485b600e866 --head f2f4d44476e0237916c37ff3cffcda2e8b87af8e --title 'Saleor · 订单折前总额补计运费税' --focus-pr --context 1 --labels examples/saleor-20058.labels.json --out output/saleor-20058
```

打开 `output/saleor-20058/index.html#pr`。先看准备数据、创建订单、通过插件重算金额三个业务函数。它们都开始调用同一个计算折前税额的函数。重算路径还有一处容易漏读的变化，行小计的累加从 `try` 内移到了捕获 `TaxError` 之后。

此次比较涵盖 7 个变更文件，新版分析 4,390 个 Python 文件的 22,875 个函数，局部视图保留 87 个函数。其余 9 个直接变更定义属于测试或辅助逻辑。仍有 10 段改动没有归到函数，逐行对照 Git 为 4 行导入和 12 行空白。参数化用例和同一测试里的后续断言供定位，不能据此声称已经执行或覆盖了所有路径。

复核时将上面命令的 `--out` 换成 `--verify`。另用 `node tests/atlas-saleor.acceptance.mjs output/saleor-20058` 对照两个提交独立记录的文件、改动行和业务证据。去掉 `--labels` 构建到另一目录，两份 `analysis.json` 的 `pr` 内容应完全一致。

## 大仓库的完整图纸

大型单仓库报告将索引和详情一起封装在 HTML 里。浏览器按需读取函数与源码，搜索和跳转无需连接服务。分析数据达到 8 MiB 时自动启用这一格式。请用支持 `DecompressionStream` 的现代浏览器打开。完整事实始终保存在 `analysis.json`。性能对照与复测边界见[大图加载验收](atlas-performance.md)。

完整开发目录恢复 Saleor 后，可重建工作台固定提交的全仓图。这与上面的订单 PR 属于不同版本。

```sh
python -B -X utf8 skills/invaria-flow/scripts/analyze.py output/sources/saleor --head b53cd6818e1bfa31037f27285a248bd89aa1dd06 --engine native --title 'Saleor · 业务与接口全景' --labels examples/saleor-full.labels.json --out output/saleor-full
python -I -B scripts/evaluate-graphql.py output/saleor-full --source output/sources/saleor
node tests/atlas-large.browser.mjs output/saleor-full
```

先从业务模块选定功能，或搜索 `orders`、`checkoutComplete`。查询订单和提交结账使用同一个 HTTP 入口。前者能找到查询方法，后者要区分框架调用的变更方法与结账代码所在的业务钩子。按声明位置核对模块，打开文件行再查装饰器和调用条件。切到 `#map` 可另看 Django 接口和函数。

第二条命令按固定提交核对[独立抽样](graphql-benchmark.md)。第三条是可选的浏览器验收，需要本地 Playwright 和 Chromium。要单独核对契约，可在第一条命令中增加 `--graphql-schema saleor/graphql/schema.graphql` 并换用新的输出目录。代码声明与契约分组展示。两者的名称吻合也不能保证请求一定进入目标方法。详见 [GraphQL 证据与范围](../skills/invaria-flow/references/graphql.md)。

## 复现示例

基础合集用自建 Git bundle 和本地源码重建，包含六个 Python 视图。基础合集读取两份 Git 历史，完整合集还会读取回收站的历史。重建只在临时目录内恢复这些版本，无需安装示例项目。普通分析不运行目标代码。

```sh
python -B -X utf8 scripts/build-atlas.py --core
python -B -X utf8 scripts/build-atlas.py --core --verify
```

产物是 `output/atlas-core.html`。完整合集还需要固定版本的 [可选语法解析器](../skills/invaria-flow/requirements-universal.txt)、Node.js 24、TypeScript 5.9.3 和 Go 工具链。用 `INVARIA_TYPESCRIPT` 指向编译器 `lib/typescript.js` 的绝对路径，用 `INVARIA_GO` 指向 Go 可执行文件。正式图纸另外通过 everystate 0.4.12 交叉检查座位模型，请按 [模型文档](../skills/invaria-flow/references/formal.md) 核对工具版本和文件指纹。

```sh
python -B -X utf8 scripts/build-atlas.py --everystate /path/to/everystate --verify
python -B -X utf8 scripts/evaluate-atlas.py
```

去掉第一行的 `--verify` 会重建根目录的 `atlas.html`。使用其他工具版本或不传外部检查器，会产生不同的检查证据。评测中的合成仓库用于检测回归，不能估计任意生产项目的准确率。

只安装了 Python 3.12 时，运行 `python -B -X utf8 scripts/atlas-lock.py` 可快速查出发布图纸和已登记输入的增删或字节变化，无需 Git、Node 或额外解析器。它不重新运行分析，也无法检验释义是否恰当。更新正式合集时先重建，在同一工具链下重新运行 `--verify` 并复核变化，最后用 `python -B -X utf8 scripts/atlas-lock.py --write` 记录新指纹。

## 参考项目和采用的做法

| 来源 | 采用的原则 | 在 Invaria 中如何验证 |
| --- | --- | --- |
| [Archify，固定版本](https://github.com/tt-a1i/archify/tree/694919b8b402137380e97b4f65f0f9ae244cf622) | 按当前问题展开图，在邻近位置显示变化和直接上下游 | 功能和模块可以双向定位，点击漏接标记可回到产生返回值和处理它的两端。 |
| [pstack，固定版本](https://github.com/cursor/plugins/tree/ddb8f8d2a0ba1b73f23431b5f03c80a3dfc6a108/pstack) | 减少读者切换上下文，主动找反例，要求可复核证据 | PR 中同时保留旧新证据、未修改调用方和断言位置。未归属的行单列。 |
| [everystate 0.4.12](https://github.com/mattzcarey/everystate/tree/e89e0c57b6edce0baa0879da4561049cced9deaf) | 枚举有限模型，复核反例，再用观测轨迹检查模型与运行行为是否相容 | [座位样例](../examples/rough-model/) 把交错步骤、状态变化和文件行绑定。 |
| [Code Simplifier](https://claude.com/marketplace/plugins/code-simplifier) · [官方源文件](https://github.com/anthropics/claude-plugins-official/blob/aecd4c852f10b466245f18383fa6aad8c0b10d57/plugins/code-simplifier/agents/code-simplifier.md) | 保留行为，只在相关改动中降低理解成本 | 简化图保留原控制流的边索引和出口，允许切回源码视图。可读性只作次要提示。 |
