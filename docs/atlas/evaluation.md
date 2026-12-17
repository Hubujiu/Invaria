# 读一张功能图，需要补多少源码

[打开阅读器](../../index.html#atlas/scau/budget) · [逐题行号和删减反例](measurements.md) · [核查清单](questions.json)

**读对结论和查到实现要分别检验。** 例如 [SCAU-Link 日志](../../index.html#atlas/scau-logs/limited)，图上能直接看出页面会写「500 / 700 条」。首轮 26 行源码能追到名为 `matching_count` 的字段，但没有说明它在哪一步加一。仅凭名称，无法排除分母是读取的 900 条或展示的 500 条。第二轮补上[计数与筛选的顺序](../../index.html#atlas/scau-logs/limited/countText~matching)，在业务图上保留一个结果节点，查证时再查看跨语言回执。

这次选了 8 个仓库、10 个问题。首轮有 8 题，第二轮保留相同题面和前提，增加 Cover Atelier 与 Google Java Format。最后单独复查了首次展示的代码。每张图都聚焦一个功能，选题没有按仓库规模、语言或业务分布随机抽样。SCAU-Link 占 3 题。

## 评阅标准

主评审对当前选题的图和阅读体验逐项打分。分数只用于比较设计，不能代表仓库代码质量、真人成功率或阅读速度。没有招募真人。片段长度、图中分支数和答题结果分别记录，均不直接换算为分数。全程静态核对固定提交，未启动目标应用、连接学校或执行数据库命令。

| 维度 | 满分 | 评阅要点 |
| --- | ---: | --- |
| 图上的结果 | 30 | 读者能否看懂入口、改变结果的条件、失败或例外？ |
| 源码对应 | 30 | 谁做决定，调用顺序如何，哪些行为取决于具体实现或外部系统？ |
| 必要上下文 | 25 | 每段解决哪个疑问，关键的自写依赖是否可查，删去后会误判什么？ |
| 查证与返回 | 15 | 能否从图直达实现，从源码反查业务位置，返回时需要记住几次跳转？ |

**最适合复用的结构是 [DeepSeek-V3](../../index.html#atlas/deepseek/finished) 的「单项 → 整批 → 呈现」。** 先解释一行如何标记结束，再说明整批何时停止，最后看用户实际收到什么。这三步用 4 个片段就能核对。**最需要保留展开入口的是 [Pi](../../index.html#atlas/pi/batch)**。只看工具的返回标记推不出下次模型请求，还要核对并行分派、循环与轮末干预。

| 图 | 图上结果 /30 | 源码对应 /30 | 必要上下文 /25 | 查证返回 /15 | 总分 | 主要依据 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| SCAU-Link 套餐 | 28 | 29 | 20 | 14 | **91** | 余额差一分钱就能多续整期，图上容易看懂。要核实日期还得追查多次转换，完整展开与相关定义等长。 |
| SCAU-Link 日志 | 29 | 29 | 20 | 12 | **90** | 读取、命中、展示三种数量区分清楚。计数从 C++ 传到 Rust 要经过多层，读者需同时核对三个名称。 |
| SCAU-Link 重连 | 28 | 27 | 21 | 13 | **89** | 先记日期再查账号决定结果。首次观察与首次跨过预约时刻容易混淆，还要排除宿主状态的变化。 |
| Pi | 26 | 28 | 19 | 12 | **85** | 非空批次里的全体判断、主循环取反和轮末干预缺一不可。回环、跨层分派和再次请求前的准备过程最费心。 |
| DeepSeek Harness | 27 | 29 | 21 | 12 | **89** | 能区分命令成功和生成摘要。为什么预算为零仍保留末条，要对照倒序循环和维护任务的返回值。 |
| DeepSeek-V3 | 28 | 29 | 24 | 14 | **95** | 短片段串起单行标记、整批继续与逐行截断。第二次循环需要滚动，结论限于参考脚本怎样调用模型和展示结果。 |
| Redis | 29 | 29 | 22 | 14 | **94** | GET 的错误与 MGET 的空位容易对照。协议原文要追到共享对象初始化，还要确认键对应的对象可见。 |
| MySQL | 27 | 30 | 23 | 14 | **94** | 执行顺序与头文件注释的冲突可直接查证。读者仍须区分跳行、正常取行和满页后的额外计数。 |
| Cover Atelier | 28 | 29 | 22 | 13 | **92** | 取消先到只走四个节点，错误提示可追到界面。核对从估时到下载的过程要跨多个回调，无法证明文件已保存。 |
| Google Java Format | 29 | 29 | 22 | 14 | **94** | 输出、写回和返回码可分别核对。同名重载和生成的实现仍需进一步判断。 |

[分项评分数据](ratings.json)按图编号记录上述判断。Cover Atelier 这里评阅的是正式图。两次独立试用的原稿分数另列。

## 十个问题和决定答案的代码

点题名打开业务节点。点右列中的链接会带着前面的阅读路径进入实现，可以逐层退回。可点「关键代码」先看改变结果的几处判定，再展开「核对来源与例外」或单段上下文。

| 题目与结果 | 最容易漏掉的依据 | 按需再查的边界 |
| --- | --- | --- |
| [SCAU-Link 套餐](../../index.html#atlas/scau/budget) · 固定 31 天套餐，余额从 2449 分增至 2450 分，预计日期从 2026-12-01 到 2027-01-01。 | 算出可续整期数后，还要证明 [日期对中的第二项](../../index.html#atlas/scau/budget/wholePeriods~cycleCheck) 是本期结束日。 | 假设服务正常、当前周期有效、无学校到期日且无月费。金额以整数分给出，类型和资费来源可查 [套餐字段](../../index.html#atlas/scau/budget/wholePeriods~packet) 与 [费用选择](../../index.html#atlas/scau/budget/wholePeriods~feeChoice)。 |
| [SCAU-Link 日志](../../index.html#atlas/scau-logs/limited) · 900 条中有 700 条命中，展示 500 条，页面写 500 / 700。 | Rust 的 total 要沿界面状态和事件回执追到 [C++ 的 matching_count](../../index.html#atlas/scau-logs/limited/countText~receiveCount~rustCount~sendCount)。还要看 [何时累加](../../index.html#atlas/scau-logs/limited/countText~matching~sortedLimit)，筛选后先计数，再看展示名额。 | 假设回调已正确装配且返回本次结果。可查 [回调注册](../../index.html#atlas/scau-logs/limited/countText~receiveCount~rustCount~receiveContext~registerReceive~registerHost) 和 [两侧字段声明](../../index.html#atlas/scau-logs/limited/countText~receiveCount~rustCount~sendCount~hostLayout~rustLayout)。未验证特定平台的二进制布局。 |
| [SCAU-Link 重连](../../index.html#atlas/scau-reconnect/slot) · 到点时缺账号，当天补绑也不再补做。 | [写入执行日期](../../index.html#atlas/scau-reconnect/slot/gate~markDay) 发生在账号检查之前。补绑时 [只替换账号列表](../../index.html#atlas/scau-reconnect/slot/gate~hostState~applyAccount)。 | 限同一天、同一进程、没有加载任务且本次已经到点。若要判断休眠后是否到点，需看 [完整时钟规则](../../index.html#atlas/scau-reconnect/slot/gate~crossed)。开机自动登录另计。 |
| [Pi 并行工具](../../index.html#atlas/pi/batch) · 被拦的一项要求结束，另一项没有，仍会发起模型请求。 | 看完「全员同意」还要跟踪主循环取反、下一轮判断和 [发起请求](../../index.html#atlas/pi/batch/allStop~joined~parallel~resume~turnOverride~loopTest~stream~provider)。 | 已知两项并行工具的最终回执，排除截断、取消和额外消息。若有 [轮末钩子](../../index.html#atlas/pi/batch/resume~turnOverride)，它可能覆盖判断。请求能否成功取决于提供方。 |
| [DeepSeek Harness 压缩](../../index.html#atlas/harness/empty) · 系统消息后仅一条提问，命令成功，未生成摘要。 | [第三个参数](../../index.html#atlas/harness/empty/emptyReply~selectRegion~rangeInputs) 是保留预算。即便取 0，仍先保留最后一条。再排除 [开头的系统消息](../../index.html#atlas/harness/empty/emptyReply~selectRegion~tail~head)，选区就为空。 | 假设 Basic 后端空闲，消息与计量一致且词元数非负。可查 [后端注册](../../index.html#atlas/harness/empty/emptyReply~preset~plugin~contract)。该输入没有进入摘要服务。 |
| [DeepSeek-V3 批量生成](../../index.html#atlas/deepseek/finished) · 先结束的那一行仍参与计算，后续词元不显示。 | [下一步传给模型的行](../../index.html#atlas/deepseek/finished/markEnd~cursor) 与 [交给用户的输出](../../index.html#atlas/deepseek/finished/markEnd~trim~printAnswers) 属于两个阶段。 | 参考脚本文件模式，两行均已读完提问，另一行仍在生成且还有余量。无需进入模型权重或推断每步的实际耗时。 |
| [Redis 读集合](../../index.html#atlas/redis/type) · GET 报 WRONGTYPE，MGET 仅在该位置留空，继续读后续键。 | [GET 的登记与转发](../../index.html#atlas/redis/key/getSpec~getEntry~get~check~errorText) 决定哪条路径发错误消息。再对照 [MGET 自己的循环](../../index.html#atlas/redis/key/multiSpec~batch)。 | 普通主库，键存在且未过期，参数和权限有效。若要区分不存在与已过期，须回到键查找路径。 |
| [MySQL 分页](../../index.html#atlas/mysql/skip) · 正偏移量在首次取数时逐行跳过。提前到头和读取失败分别传回 −1 和 1。 | [初始化赋值](../../index.html#atlas/mysql/skip/firstRead~arm) 与头文件注释有出入。跳行循环原样交回非零状态，需查 [迭代器接口](../../index.html#atlas/mysql/skip/firstRead~advance~contract) 才知道含义。 | 普通 SELECT，根迭代器负责分页，下游初始化成功。排除标量子查询。该结论只用于跳行阶段，[额外计数](mysql.md) 有不同处理。无法推断物理读盘次数。 |
| [Cover Atelier 导出](../../index.html#atlas/cover/encode) · AVIF 已收到估时，主线程先处理取消。提示「已取消 AVIF 导出」，不发起下载。 | 估时只报告进度。要确认 [成功与取消共用结束判断](../../index.html#atlas/cover/encode/encodeCall~finalMessage~finish)，再查 [下载依赖成功结果](../../index.html#atlas/cover/encode/encodeCall~click)。 | 一次导出，页面仍在，取消回调已触发，无其他错误或提示覆盖。主线程受理的先后与后台完成时间可能不同。 |
| [Google Java Format 检查](../../index.html#atlas/java/policy) · A.java 有差异时，两种检查都只打印路径和换行，原文件不变。增加差异退出选项，返回值从 0 变为 1。 | [检查开关与默认值](../../index.html#atlas/java/policy/status~flags~defaults)、[写回条件](../../index.html#atlas/java/policy/status~write~conflict) 和 [打印路径](../../index.html#atlas/java/policy/status~print~path) 各有依据。 | 单文件，合法选项在文件名前，任务各环节成功。只问 formatFiles 的返回值。可继续核对 [重载入口如何处理返回值](../../index.html#atlas/java/policy/status~code~route~invoke~writers~cli)。 |

## 当前阅读器的代码范围

图上首先显示业务摘要。首层行是点击「关键代码」后优先展示的 2–4 个片段中的判定行。只看这一层可能漏掉必要的装配、参数解释或提前返回。展开全部判定行仍有节选，省略号标出中间跳过的行。再点「查看上下文」读取带条件和作用域的完整片段。

| 图 | 首层行 | 判定行 | 展开行 | 完整定义行 | 片段数 | 最深跳数 | 已走分支 | 已达终点 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| SCAU-Link 套餐 | 12 | 27 | 53 | 53 | 8 | 2 | 8/8 | 5/5 |
| SCAU-Link 日志 | 14 | 32 | 88 | 547 | 12 | 7 | 9/9 | 5/5 |
| SCAU-Link 重连 | 15 | 33 | 54 | 247 | 7 | 4 | 6/6 | 4/4 |
| Pi | 11 | 32 | 51 | 337 | 8 | 7 | 10/10 | 2/2 |
| DeepSeek Harness | 18 | 38 | 60 | 142 | 8 | 7 | 8/8 | 5/5 |
| DeepSeek-V3 | 18 | 18 | 23 | 126 | 4 | 2 | 8/8 | 2/2 |
| Redis | 21 | 27 | 46 | 321 | 7 | 4 | 7/7 | 4/4 |
| MySQL | 20 | 20 | 35 | 87 | 4 | 2 | 13/13 | 3/3 |
| Cover Atelier | 26 | 35 | 72 | 185 | 7 | 3 | 15/15 | 4/4 |
| Google Java Format | 11 | 22 | 38 | 216 | 10 | 2 | 8/8 | 5/5 |
| 合计 | 166 | 284 | 520 | 2,261 | 75 | 每题 2–7 | 92/92 | 39/39 |

10 张图共 86 个节点，57 条说明路径经过 99 条已标注边中的 99 条，包括 4 条回边。这里只检查图内给出的选择，不能推断已覆盖实际代码中的所有路径或跨条件组合。[测量明细](measurements.md)列出每段原文的行号、完整定义和文件范围、删去后可能误判的内容，以及可直达实现的链接。

- 按**文件和行号去重**，每题单独统计。展开行包含空行和注释，定义基线取相关函数、声明或配置的完整范围。SCAU-Link 套餐题的完整选段与定义行数相同。Redis 题涉及 165 行的共享对象初始化函数，但核对协议错误名只需其中 2 行。两例都说明，整段代码长度无法代表人的必读量。
- **跳数**计算从首个片段出发沿推荐路径继续追查的最大层数，包括调用、对照和数据传递。打开次数按不同片段计，未计选择节点、滚动和返回。Pi 的 8 个片段最长需要连看 7 层，合看关键行可以减少来回记忆。
- **最小值**限定在给定判定行与已收录完整片段中。允许从任一节点沿双向引用进入，必须算上中间片段。先取去重行数最少，再选片段数最少。10 题当前推荐路径均达到这两个条件。这个计算无法发现遗漏的判定行，也无法证明这些行在语义上已经充分。首轮日志题就是一个反例。

## 两轮独立读题与首层复查

每组由一名未参与编写相应材料的智能体独立答题。只提供该组材料，禁止查询仓库、网络、他人结论或运行目标代码。图组看经过中性化处理的业务标题、用途、节点摘要、边与情景。部分标题和示例删去了直接复述题面数字和结果的句子。代码组看按推荐路径排列的片段原文、文件、符号和行号。参考答案、跳转说明和删减理由均未提供。

主评审核对业务走向、顺序和题设边界。评阅代码时，还要判断结论能否被给出的实现独立支持，核对能从材料确认的精确返回值和提示。原始提示要求指出关键依据和缺失信息，没有预先要求逐字写出提示或错误号。试读只涉及文本材料，无法验证界面查找时间和真人理解难度。

### 首轮

[原始提示](round-1/prompts.md) · [业务图材料](round-1/graph.json) · [图组答卷](round-1/graph-answers.md) · [完整片段材料](round-1/code.json) · [代码组答卷](round-1/code-answers.md) · [首轮行号与测量](round-1/measurements.json)

首轮 6 个仓库、8 张图，68 个节点、41 条说明路径，图内边 76/76、分支出口 69/69、终点 30/30。31 个片段共 195 行，其中标出 96 行判定依据，对应完整定义 1,251 行。

**图组正确判断了 8/8 个核心业务走向。完整片段组只有 2/8 题依据充分，5/8 题需要额外条件，1/8 题缺少判断数值的关键证据。** 第 2 题答卷提出 700 这个候选值，也明确指出只看到字段传递，无法确认计数方式。因此没有把这个答案记为证据充分。

| 题号 | 代码组证据 | 首轮局限及第二轮补充 |
| --- | --- | --- |
| 1 套餐 | 有条件 | 只能确认传给日期转换函数的参数。补入资费选择、日期转换、月费分支的边界与最终返回。 |
| 2 日志 | 缺关键数值依据 | 缺少筛选前后计数的位置。补入初始化、逐条筛选、显示名额和最终结果构造。 |
| 3 重连 | 有条件 | 只知道写日期和查账号的先后，不知道补绑会不会重建定时器。补入宿主状态、账号回执与时钟规则。 |
| 4 Pi | 有条件 | 缺少并行分派及轮末提前结束的判断。补入转发与覆盖条件。 |
| 5 Harness | 有条件 | 缺少计量节点的顺序和外层是否转交空值。补入列表构造与维护任务返回。 |
| 6 DeepSeek-V3 | 充分 | 足以判断调用与返回。另加打印位置，确认显示端使用了这份结果。 |
| 7 Redis | 有条件 | 缺少 GET 到通用读取函数的转发。补入两个命令登记和 GET 入口。 |
| 8 MySQL | 充分 | 首轮片段已给出非零信号和接口契约。第二轮在跳行节点注明 −1 与 1，区分额外计数阶段。 |

匿名图组未拿到部分精确措辞。例如 Redis 的类型错误和空值在正式图中已有 WRONGTYPE 和 null，首轮匿名材料对这些说明作了简化。表述缺口应先对照实际题包。

### 同一批八道题，补上依据的代价

下面只比较两轮的完整片段组，排除新增的两道题。主评审以相同标准判断，在题设前提之外还需要补充哪些事实，才能把结果从代码中推出来。

| 完整片段组 | 依据充分 | 需额外条件 | 关键数值缺证 | 片段数 | 去重展开行 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 首轮 8 题 | 2 | 5 | 1 | 31 | 195 |
| 第二轮前 8 题 | 6 | 2 | 0 | 58 | 410 |

第二轮第 1、2、5、6、7、8 题有充分依据。Redis 以普通主库取到有效集合对象为界，题目没有要求证明数据库如何取得该对象。第 3 题仍要确认宿主保留计时状态。第 4 题省去了下一次请求前的准备过程，不能仅凭两条工具回执排除中途退出。

**展开范围增加了 215 行，依据充分的题目多了 4 道。** 这个对照无法说明每一行都不可缺。优先精简读者一开始必须同时看的内容，再保留按需核查完整实现的路径。

### 第二轮

前 8 题与首轮题面和前提逐字一致，另加第 9 题 Cover Atelier 和第 10 题 Google Java Format。第 9 题在图上只需解释先到的事件、界面和下载行为，方法名由代码组核查。第 10 题图上已有返回码，图组也要能辨认两种输出。

- 图组和完整片段组继续独立读题。完整片段组共 75 段 523 行，其中日志题有 3 行重叠，逐题去重后是 520 行。
- 增设判定行组，只给全部 282 行判定依据、文件、符号和行号。它看不到完整片段或界面附带的解释。当时的首层共 164 行，第二轮没有单独试读该范围。

[第二轮原始提示](round-2/prompts.md) · [当时的判定行清单](round-2/questions.json) · [第二轮测量](round-2/measurements.json)

| 独立读题 | 核心业务走向 | 仍需限定的结论 |
| --- | --- | --- |
| [业务图](round-2/graph.json) · [原始答卷](round-2/graph-answers.md) | 10/10 | 第 9 题能判断取消先到和可见结果，图中没有实现位置。第 7 题匿名材料删去了错误原名。第 10 题能区分两个返回码。 |
| [完整片段](round-2/code.json) · [原始答卷](round-2/code-answers.md) | 10/10 | 第 3 题要沿用同一宿主的计时状态。第 4 题需假设 `finishTurn` 没有要求结束，摘录省去了下一次模型请求前的部分准备流程。 |
| [判定行](round-2/key.json) · [原始答卷](round-2/key-answers.md) | 10/10 | 同样受第 3、4 题边界约束。第 7 题还缺 GET 查键的一行，第 9 题缺少取消信号传入编码器的一行。 |

**试读后的正式版本有两处判定行增补。** Redis 加入 [第 326 行的查键调用](../../index.html#atlas/redis/type/get)，Cover Atelier 加入 [第 218 行的取消信号传递](../../index.html#atlas/cover/encode/encodeCall)。两行原本都在完整片段里。首层范围从 164 行变为 166 行，全部判定行从 282 行变为 284 行，展开后仍为 520 行。判定行组读到的是增补前的版本。MySQL 补充说明了两处选段之间的 7 行只有批处理注释。

封存答卷后，Pi 增加了[按需展开的请求准备过程](../../index.html#atlas/pi/batch/resume~loopTest~nextSettings~pendingPoll~stageMessages~prepareRequest~requestSettings~stream)，另有少量业务文案调整。这些改动没有改变必查片段的统计。

同一批次每类材料仅有一份答卷。上表的 10/10 只记录在题设下答对业务方向的题数。它不意味着摘录消除了所有证据缺口，也无法推出实际读者的理解速度或准确率。

### 单独查漏，只给首层 166 行

[提示词](round-3/prompts.md) · [首层材料](round-3/first.json) · [原始答卷](round-3/first-answers.md) · [首层选段顺序](round-3/questions.json)

另一名智能体只读正式版首层的 36 处节选，题面和前提与第二轮相同，没有节点解说、答案和其余代码。**首层适合定位关键条件，单独使用时可能无法证明整个结论。** 第 4 题连是否真正发起模型请求都无法确认。第 9 题能读到取消分支，却不能确认错误一定符合界面识别条件。第 10 题缺少初始标记和差异比较的实现。这次只记录缺口，不把条件性回答换算为正确率或阅读速度。

下表列出「核对来源与例外」中的其余 39 个片段。每道题还可以点「查看上下文」补齐首层片段内省去的行。片段名称与[逐行清单](measurements.md)一致。

| 题目 | 首层还缺什么 | 可展开的其余判定依据 |
| --- | --- | --- |
| 1 套餐 | 核对资费来源、日期转换和月费分支的结束位置，不能只确认传给转换函数的参数。 | [`feeChoice`](../../index.html#atlas/scau/budget/wholePeriods~feeChoice)、[`billingDay`](../../index.html#atlas/scau/budget/wholePeriods~cycleCheck~billingDay)、[`monthAnchor` → `monthEnd`](../../index.html#atlas/scau/budget/wholePeriods~monthAnchor~monthEnd)、[`forecast`](../../index.html#atlas/scau/budget/wholePeriods~fixedDate~forecast) |
| 2 日志 | 虽然看到了计数器，仍需证明命中计数填入正确字段，回执构造了页面状态。 | [`receiveCount`](../../index.html#atlas/scau-logs/limited/countText~receiveCount)、[`loadSource` → `scanRows` → `finish` → `counts`](../../index.html#atlas/scau-logs/limited/countText~receiveCount~rustCount~sendCount~loadSource~scanRows~finish~counts)、[`counterStart`](../../index.html#atlas/scau-logs/limited/countText~matching~counterStart)、[`sortedLimit`](../../index.html#atlas/scau-logs/limited/countText~matching~sortedLimit)、[`createSelection`](../../index.html#atlas/scau-logs/limited/countText~createSelection) |
| 3 重连 | 补绑是否重置定时状态，保存后即时连接走哪条路径。 | [`clockFields`](../../index.html#atlas/scau-reconnect/slot/gate~crossed~clockFields)、[`hostState` → `applyAccount` → `saveKind` → `saveReceipt`](../../index.html#atlas/scau-reconnect/slot/gate~hostState~applyAccount~saveKind~saveReceipt) |
| 4 Pi | 聚合结果是否真正交给并行分派，能否提前结束，下一轮是否真的发起模型请求。 | [`joined` → `parallel`](../../index.html#atlas/pi/batch/allStop~joined~parallel)、[`turnOverride`](../../index.html#atlas/pi/batch/resume~turnOverride)、[`stream` → `provider`](../../index.html#atlas/pi/batch/resume~loopTest~stream~provider) |
| 5 Harness | 题给 Basic 后端。若要核对空值如何转交、两份节点列表如何配对，还需查看维护任务。 | [`maintenance` → `idleOnly` → `returnJob`](../../index.html#atlas/harness/empty/emptyReply~maintenance~idleOnly~returnJob)、[`rangeInputs`](../../index.html#atlas/harness/empty/emptyReply~selectRegion~rangeInputs) |
| 6 DeepSeek-V3 | 已给出脚本调用和打印所需的全部判定行。不能借此确定模型内部实际工作量。 | 无其他判定片段，可看[模型调用](../../index.html#atlas/deepseek/finished/markEnd~cursor)。 |
| 7 Redis | 虽然看到了 GET 查键，还需确认登记的入口是否确实转给通用读取函数。 | [`getSpec` → `getEntry`](../../index.html#atlas/redis/key/getSpec~getEntry)、[`multiSpec`](../../index.html#atlas/redis/key/multiSpec) |
| 8 MySQL | 跳行阶段的判定行已全部列出。改问满页后的额外计数，需要另一条路径。 | 无其他判定片段，可查[额外计数](mysql.md)。 |
| 9 Cover Atelier | 估时是否已经结束等待、哪个监听器触发取消、错误的类型和名称是否符合界面条件。 | [`estimateMessage`](../../index.html#atlas/cover/encode/encodeCall~estimateMessage)、[`finalMessage`](../../index.html#atlas/cover/encode/encodeCall~finalMessage)、[`abortName`](../../index.html#atlas/cover/cancelled/finish~abortName) |
| 10 Google Java Format | 初始 `allOk`、`changed()` 的语义、默认参数、写回冲突与输出路径的来源。 | [`sameText`](../../index.html#atlas/java/policy/status~sameText)、[`flags` → `defaults`](../../index.html#atlas/java/policy/status~flags~defaults)、[`initial`](../../index.html#atlas/java/policy/status~initial)、[`conflict`](../../index.html#atlas/java/policy/status~write~conflict)、[`path`](../../index.html#atlas/java/policy/status~print~path) |

两个追问特别值得保留。Pi 若允许轮末钩子直接结束，哪怕整批没有要求终止，也可能不再请求模型。可从[轮末判断](../../index.html#atlas/pi/batch/resume~turnOverride)继续查[下一轮的准备与实际调用](../../index.html#atlas/pi/batch/resume~loopTest~nextSettings~pendingPoll~stageMessages~prepareRequest~requestSettings~stream~provider)。Cover Atelier 若只知道用户点过取消，尚需核对[界面回调如何进入监听器](../../index.html#atlas/cover/export/modalProps~cancelClick~finalMessage)，再看[取消错误如何变成提示](../../index.html#atlas/cover/cancelled/finish~abortName~noticeMap)。

## 同一问题换用两版 Skill

[Cover Atelier 的独立对照](cover.md)采用同一仓库、固定提交和提问，两个智能体分别使用不同的 Skill 快照。两份原稿都答对两次 58%、取消时序、提示和其他格式的差异。主评审按相同量表评价原稿，原始材料见[版本和题面记录](trial/README.md)。

| 原始图 | 图上结果 /30 | 源码对应 /30 | 上下文 /25 | 查证返回 /15 | 总分 |
| --- | ---: | ---: | ---: | ---: | ---: |
| A | 22 | 28 | 15 | 7 | 72 |
| B | 28 | 27 | 22 | 13 | 90 |

A 对少见错误保留了更多细节，但查一个取消动作要经过多步准备过程。B 合并了准备过程，保留改变结果的先后条件，可从结束判断反查弹窗。它对后续清理异常的说明较简略。各版本只有一次生成，无法把分差单独归因于 Skill。当前阅读器里的正式图综合了复核意见，单独评为 92 分。

## 可复用的取舍

1. **先区分读者要判断什么。** 只问重连的检查先后，12 行就够。若问补绑后的实际行为，还要核查账号更新是否改变定时器。不要为了缩短展示而悄悄增加前提。
2. **合并不改变结果的准备过程。** 一旦影响可见结果或允许取消，就要把条件留在图里。后台已经完成工作和主线程已经处理成功消息，可能发生在不同时间。
3. **自写封装要追到决定处。** 计数追到累加，字段追到赋值，类型追到构造，接口追到实现或能解释结果的契约。外部服务只承诺「发起调用」时，图上不能提前写成「调用成功」。
4. **把追问放在原位置附近。** 默认层优先给出条件和结果。余下来源、例外、替代分派和额外契约按需展开，让读者能回到原来的图节点和阅读路径。
5. **用删段反例检验充分性。** 隐去答案，请独立读者只凭所给材料指出能排除哪些解释。若仍需假定一个本应由源码确定的事实，优先补上这一段，再考虑缩短。

## 复查

在仓库根目录使用 Node.js 24 运行下列命令。评测与题包生成均独立于 Skill 和阅读器运行时。默认核对固定提交、归档片段、行号、局部匹配和链接。若已有目标提交的本地 Git 检出，可额外校验原文件和完整摘要，例如 [MySQL 稀疏检出步骤](mysql.md)。每张图都可用相同方法复核。

```sh
node scripts/atlas-evaluation.mjs --check
node scripts/atlas-evaluation.mjs --brief
node scripts/atlas-evaluation.mjs --graph mysql --repo mysql=/path/to/mysql
node --test tests/atlas-evaluation.test.mjs
node scripts/atlas-probes.mjs --check
node scripts/atlas-probes.mjs --render 1 code
node scripts/atlas-probes.mjs --render 2 key
node scripts/atlas-probes.mjs --render 3 first
```

[评测脚本](../../scripts/atlas-evaluation.mjs) 对每道题最多搜索 10,000 个片段组合，限制为 128 段、每段最多 18 行、128 个判定行。超出上限时会要求拆题。可查看[小图校验](../../tests/atlas-evaluation.test.mjs)，其中 150 个确定性小图与全子集枚举逐一比较。

[匿名材料生成脚本](../../scripts/atlas-probes.mjs)不写文件。归档中包含每轮发出的材料、原始提示、答卷、问题清单、测量和当时的图结构。复核脚本先比对每份文件的 SHA-256，再按当时的判定行、引用路径和图结构重新生成相同的题包与测量。归档固定为 UTF-8、LF 换行。若想比较当前图和历史材料，用 `--render current code`。各轮具体哈希见[首轮记录](round-1/SHA256SUMS)、[第二轮记录](round-2/SHA256SUMS)与[首层复查记录](round-3/SHA256SUMS)。
