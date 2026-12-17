# 多仓图谱与源码阅读核查

[设计评阅与独立读题](evaluation.md) · [问题清单](questions.json)

本次复核 8 个仓库的 10 张功能图，共 86 个节点、57 条说明路径。按题分别去重后，打开「关键代码」首先看到 166 行，全部判定行共 284 行，展开推荐的 75 段上下文共 520 行，对应完整声明和定义共 2261 行。

| 图 | 已走边 | 分支出口 | 终点 | 首层行 | 判定行 | 展开行 | 最少行 | 定义行 | 文件行 | 打开片段 | 最深跳数 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| scau | 8/8 | 8/8 | 5/5 | 12 | 27 | 53 | 53 | 53 | 203 | 8 | 2 |
| scau-logs | 9/9 | 9/9 | 5/5 | 14 | 32 | 88 | 88 | 547 | 5276 | 12 | 7 |
| scau-reconnect | 7/7 | 6/6 | 4/4 | 15 | 33 | 54 | 54 | 247 | 2423 | 7 | 4 |
| pi | 12/12 | 10/10 | 2/2 | 11 | 32 | 51 | 51 | 337 | 952 | 8 | 7 |
| harness | 8/8 | 8/8 | 5/5 | 18 | 38 | 60 | 60 | 142 | 1948 | 8 | 7 |
| deepseek | 10/10 | 8/8 | 2/2 | 18 | 18 | 23 | 23 | 126 | 185 | 4 | 2 |
| redis | 8/8 | 7/7 | 4/4 | 21 | 27 | 46 | 46 | 321 | 10133 | 7 | 4 |
| mysql | 14/14 | 13/13 | 3/3 | 20 | 20 | 35 | 35 | 87 | 4671 | 4 | 2 |
| cover | 15/15 | 15/15 | 4/4 | 26 | 35 | 72 | 72 | 185 | 533 | 7 | 3 |
| java | 8/8 | 8/8 | 5/5 | 11 | 22 | 38 | 38 | 216 | 914 | 10 | 2 |

分支出口指拥有两个及以上去向的业务节点的出边。示意路径可以多次经过同一节点。每条边和终点只计一次。覆盖结果只描述图内已标注的选择，不能推断项目测试覆盖率。

业务图起初不要求读代码。首层行是点开「关键代码」时先展示的部分判定依据，优先呈现改变结果的条件和输出。只读首层可能漏掉必要的参数、装配或例外。其余判定行、完整片段和原文件可以按需展开。

判定行由评审者指定，每组写明删去后可能产生的误读。展开行包括推荐路径上选中的片段和过渡片段。最少行在当前图各节点可打开的完整片段中求解，含可用的双向引用，要求覆盖相同的判定行，并计入沿途必经片段。先最小化去重行数，再最小化片段个数。语义上也许有其他证法，脚本只比较给定行集。

定义行按涉及的完整函数、声明或配置范围统计。文件行按相同文件的完整行数统计。所有数量以文件和行号去重，起止行均计入。空行和注释计入展示范围。这些基线不能代表人的阅读时长或阅读量。

打开片段列统计沿链接逐个核查时打开的不同片段数。最深跳数是推荐路径中从节点首个所选片段继续查看本仓关联依据的最大层数，含调用、对照和数据关系。选节点、滚动、回退和重复查看不计。该数字不等于端到端点击次数。

## SCAU-Link · 套餐为什么显示「预计到期」？

[打开功能图](../../index.html#atlas/scau/budget) · [图数据](../../examples/atlas/scau.flow.json) · [固定提交](https://github.com/Hubujiu/SCAU-Link/tree/32a153e0bf6a9fd70e7a3acee5d1962c924c5514)

**服务正常，学校没给到期日。31 天固定套餐每期 2450 分，本期到 2026-12-01。余额从 2449 分到 2450 分，预计日期从哪天起算？**

按整数分计算，刚好从 0 期变成 1 期。假设当前周期有效且没有月费，从本期末加 31 天，预计到期日从 2026-12-01 变为 2027-01-01。

从 `budget.wholePeriods` 开始。推荐按以下顺序核查。

- [`wholePeriods` → `feeChoice`](../../index.html#atlas/scau/budget/wholePeriods~feeChoice)
- [`wholePeriods` → `cycleCheck` → `billingDay`](../../index.html#atlas/scau/budget/wholePeriods~cycleCheck~billingDay)
- [`wholePeriods` → `monthAnchor` → `monthEnd`](../../index.html#atlas/scau/budget/wholePeriods~monthAnchor~monthEnd)
- [`wholePeriods` → `fixedDate` → `forecast`](../../index.html#atlas/scau/budget/wholePeriods~fixedDate~forecast)

「关键代码」先展示 `wholePeriods`、`cycleCheck`、`fixedDate` 中的 12 行。

只看除法和续期公式需要 14 行。另加 7 行能确认周期末日。完整核查还覆盖资费选择、起止日转换、月费分支的边界以及最终日历日期。已知无月费时可折叠第 181 至 196 行。

推荐路径达到图内相同判定行的最小覆盖。

| 片段 | 判定行 | 展开范围 | 定义范围 | 删去可能造成的误读 |
| --- | --- | --- | --- | --- |
| `wholePeriods` · `src/desktop/package_detail.cpp` | 176-180 | 173–180 | [173–202](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/package_detail.cpp#L173-L202) | 无法判断除数来源、整数期数和进入月费分支的条件。 |
| `feeChoice` · `src/desktop/package_detail.cpp` | 164 | 163–165 | [163–165](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/package_detail.cpp#L163-L165) | 不能确认无月费时选择了题给的固定周期费。 |
| `cycleCheck` · `src/desktop/package_detail.cpp` | 60,63 | 58–64 | [58–64](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/package_detail.cpp#L58-L64) | 无法确认返回的第二项是本期结束日。 |
| `billingDay` · `src/desktop/package_detail.cpp` | 53-56 | 50–57 | [50–57](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/package_detail.cpp#L50-L57) | 无法确认从账单日期到日历日的转换是否有偏移。 |
| `monthAnchor` · `src/desktop/package_detail.cpp` | 181,183,188,191 | 181–191 | [173–202](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/package_detail.cpp#L173-L202) | 无法确认下次扣费日与当前日期的选择是否仅在月费分支内。 |
| `monthEnd` · `src/desktop/package_detail.cpp` | 192,195-196 | 192–196 | [173–202](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/package_detail.cpp#L173-L202) | 无法确认月费分支在固定周期计算前已经闭合。 |
| `fixedDate` · `src/desktop/package_detail.cpp` | 197-201 | 197–202 | [173–202](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/package_detail.cpp#L173-L202) | 无法判断天数校验、续期起点和加上的天数。 |
| `forecast` · `src/desktop/package_detail.cpp` | 75-77 | 74–78 | [74–78](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/package_detail.cpp#L74-L78) | 只能知道传入日期，无法确认最后是否转换为同一天。 |

## SCAU-Link · 记录页的 500 / 700 条是什么意思？

[打开功能图](../../index.html#atlas/scau-logs/limited) · [图数据](../../examples/atlas/scau-logs.flow.json) · [固定提交](https://github.com/Hubujiu/SCAU-Link/tree/32a153e0bf6a9fd70e7a3acee5d1962c924c5514)

**日志共 900 条，符合筛选的有 700 条，实际展示 500 条。页面分母是 700 还是 900？**

显示 500 / 700 条。筛选命中后先把计数加一，再检查展示上限。这个命中数经 C++ 事件和 Rust 回执传到界面的 total。假设回调正确装配并收到本次查询结果。

从 `limited.countText` 开始。推荐按以下顺序核查。

- [`countText` → `receiveCount` → `rustCount` → `sendCount` → `loadSource` → `scanRows` → `finish` → `counts`](../../index.html#atlas/scau-logs/limited/countText~receiveCount~rustCount~sendCount~loadSource~scanRows~finish~counts)
- [`countText` → `matching` → `counterStart`](../../index.html#atlas/scau-logs/limited/countText~matching~counterStart)
- [`countText` → `matching` → `sortedLimit`](../../index.html#atlas/scau-logs/limited/countText~matching~sortedLimit)
- [`countText` → `createSelection`](../../index.html#atlas/scau-logs/limited/countText~createSelection)

「关键代码」先展示 `countText`、`matching`、`sendCount`、`rustCount` 中的 14 行。

前 26 行解释界面字段的传递。继续追到筛选器、两个计数的初始化与实际累加、结果结构和后台赋值。已知 500 条实际展示且回调正确，不需要先读跨语言布局。

推荐路径达到图内相同判定行的最小覆盖。

| 片段 | 判定行 | 展开范围 | 定义范围 | 删去可能造成的误读 |
| --- | --- | --- | --- | --- |
| `countText` · `src/nsh/src/pages.rs` | 1854 | 1851–1858 | [1835–1880](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/nsh/src/pages.rs#L1835-L1880) | 无法确认斜杠两边的实际显示顺序。 |
| `receiveCount` · `src/nsh/src/lib.rs` | 351 | 350–353 | [206–355](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/nsh/src/lib.rs#L206-L355) | 无法确认页面的 total 取自回执第二项。 |
| `rustCount` · `src/nsh/src/backend.rs` | 320 | 319–323 | [238–334](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/nsh/src/backend.rs#L238-L334) | 不知道成功回执第二项取自哪个事件字段。 |
| `sendCount` · `src/nsh/host.cpp` | 170-171 | 164–172 | [87–207](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/nsh/host.cpp#L87-L207) | 不知道 C++ 是否用同一计数填充列表长度和分母。 |
| `loadSource` · `src/desktop/backend.cpp` | 1230,1235-1236 | 1228–1237 | [1203–1238](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/backend.cpp#L1203-L1238) | 无法确认这次发回的事件取自本地查询结果。 |
| `scanRows` · `src/desktop/backend.cpp` | 459-460,464 | 453–464 | [412–465](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/backend.cpp#L412-L465) | 无法确认每条记录都参与筛选及最终返回的是同一份结果。 |
| `finish` · `src/desktop/logs.cpp` | 200,204 | 200–205 | [200–205](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/logs.cpp#L200-L205) | 无法确认累计变量填入结果的顺序。 |
| `counts` · `src/desktop/logs.hpp` | 26-28 | 26–29 | [26–29](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/logs.hpp#L26-L29) | 无法确认匿名返回值的第二项对应哪个字段。 |
| `matching` · `src/desktop/logs.cpp` | 180-188,190 | 179–190 | [179–198](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/logs.cpp#L179-L198) | 不知道两个计数各在筛选和上限检查的哪一步增加。 |
| `counterStart` · `src/desktop/logs.hpp` | 37 | 33–38 | [33–45](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/logs.hpp#L33-L45) | 不能确定计数是否从零开始。 |
| `sortedLimit` · `src/desktop/logs.cpp` | 191,193,195 | 188–198 | [179–198](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/logs.cpp#L179-L198) | 无法确认达到上限后仅替换展示项，命中数仍会保留。 |
| `createSelection` · `src/desktop/backend.cpp` | 412-413 | 412–415 | [412–465](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/backend.cpp#L412-L465) | 无法确认每次查询都创建新的筛选器。 |

## SCAU-Link · 错过重连时间还会补做吗？

[打开功能图](../../index.html#atlas/scau-reconnect/slot) · [图数据](../../examples/atlas/scau-reconnect.flow.json) · [固定提交](https://github.com/Hubujiu/SCAU-Link/tree/32a153e0bf6a9fd70e7a3acee5d1962c924c5514)

**今天定时检查已满足触发条件，应用没有加载任务，却没绑定校园网账号。同一天同一进程内补绑后，会补做这次重连吗？**

不会。本次到点先记下今天，再检查账号。补绑更新账号资料，定时器当天不会重复触发。假设预约不变、时钟正常，即使重新创建定时器，首次检查也没有此前的观测值，之后同日不会再次跨过预约时间。

从 `slot.gate` 开始。推荐按以下顺序核查。

- [`gate` → `crossed` → `clockFields`](../../index.html#atlas/scau-reconnect/slot/gate~crossed~clockFields)
- [`gate` → `hostState` → `applyAccount` → `saveKind` → `saveReceipt`](../../index.html#atlas/scau-reconnect/slot/gate~hostState~applyAccount~saveKind~saveReceipt)

「关键代码」先展示 `gate`、`crossed` 中的 15 行。

已知首次到点，12 行能核对先后顺序。追加核查账号回执与定时器生命周期。保持同一预约且时钟正常，即使重建定时器，首次检查没有上次日期，之后同一天也不再跨点。即时登录另有条件。

推荐路径达到图内相同判定行的最小覆盖。

| 片段 | 判定行 | 展开范围 | 定义范围 | 删去可能造成的误读 |
| --- | --- | --- | --- | --- |
| `gate` · `src/nsh/host.cpp` | 235,238-240 | 234–241 | [234–241](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/nsh/host.cpp#L234-L241) | 不知道检查账号是否发生在时钟判定之后。 |
| `crossed` · `src/desktop/platform.cpp` | 162-172 | 161–173 | [161–173](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/platform.cpp#L161-L173) | 无法确认日期先被记下，以及预约已经过点后还能否触发。 |
| `clockFields` · `src/desktop/platform.hpp` | 27-28 | 26–31 | [26–31](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/platform.hpp#L26-L31) | 无法确认新定时器是否带有上次观察和执行日期。 |
| `hostState` · `src/nsh/host.cpp` | 218-220 | 218–220 | [211–356](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/nsh/host.cpp#L211-L356) | 不知道替换账号列表是否连同定时器一起替换。 |
| `applyAccount` · `src/nsh/host.cpp` | 284-287 | 284–291 | [284–328](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/nsh/host.cpp#L284-L328) | 无法确认账号变更回执更新了宿主的哪一项。 |
| `saveKind` · `src/desktop/backend.cpp` | 1030,1034,1036-1037 | 1030–1038 | [1030–1111](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/backend.cpp#L1030-L1111) | 不能确认普通补绑发出的事件类型。 |
| `saveReceipt` · `src/desktop/backend.cpp` | 1105-1109 | 1105–1111 | [1030–1111](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/backend.cpp#L1030-L1111) | 容易将保存后另行请求的即时连接误当作定时补做。 |

## Pi · 工具被拦截，为什么 Pi 还会继续回答？

[打开功能图](../../index.html#atlas/pi/batch) · [图数据](../../examples/atlas/pi.flow.json) · [固定提交](https://github.com/earendil-works/pi/tree/e7eafcaa6663271ff9cd21c203113e31d07225a6)

**并行工具批中，第一项被拦截并要求终止，第二项执行成功且未要求终止。还会再调用模型吗？**

会。只有每项都明确要求结束，整批才停。主循环将这个结论取反。假设实际走并行分支，配置和单项均未要求串行，回执已确定，没有额外消息、轮次干预、取消、截断或异常。发起调用并不保证得到回答。

从 `batch.allStop` 开始。推荐按以下顺序核查。

- [`allStop` → `joined` → `parallel` → `resume` → `turnOverride` → `loopTest` → `stream` → `provider`](../../index.html#atlas/pi/batch/allStop~joined~parallel~resume~turnOverride~loopTest~stream~provider)

「关键代码」先展示 `allStop`、`resume`、`loopTest` 中的 11 行。

推荐路径达到图内相同判定行的最小覆盖。

| 片段 | 判定行 | 展开范围 | 定义范围 | 删去可能造成的误读 |
| --- | --- | --- | --- | --- |
| `allStop` · `packages/agent/src/agent-loop.ts` | 691 | 690–692 | [690–692](https://github.com/earendil-works/pi/blob/e7eafcaa6663271ff9cd21c203113e31d07225a6/packages/agent/src/agent-loop.ts#L690-L692) | 无法看出终止需要所有工具都同意。 |
| `joined` · `packages/agent/src/agent-loop.ts` | 658 | 656–660 | [592–660](https://github.com/earendil-works/pi/blob/e7eafcaa6663271ff9cd21c203113e31d07225a6/packages/agent/src/agent-loop.ts#L592-L660) | 不能确认辅助函数的结论是否传入了这次并行批的返回值。 |
| `parallel` · `packages/agent/src/agent-loop.ts` | 525-532 | 525–533 | [518–533](https://github.com/earendil-works/pi/blob/e7eafcaa6663271ff9cd21c203113e31d07225a6/packages/agent/src/agent-loop.ts#L518-L533) | 无法确认主循环如何进入并行实现，或外层是否原样转交批结果。 |
| `resume` · `packages/agent/src/agent-loop.ts` | 276-281 | 276–281 | [172–330](https://github.com/earendil-works/pi/blob/e7eafcaa6663271ff9cd21c203113e31d07225a6/packages/agent/src/agent-loop.ts#L172-L330) | 可能漏掉主循环对整批终止条件取反。 |
| `turnOverride` · `packages/agent/src/agent-loop.ts` | 295,298-300,303-308 | 295–308 | [172–330](https://github.com/earendil-works/pi/blob/e7eafcaa6663271ff9cd21c203113e31d07225a6/packages/agent/src/agent-loop.ts#L172-L330) | 无法排除轮末钩子在再次进入循环前主动结束。 |
| `loopTest` · `packages/agent/src/agent-loop.ts` | 192,194-196 | 192–196 | [172–330](https://github.com/earendil-works/pi/blob/e7eafcaa6663271ff9cd21c203113e31d07225a6/packages/agent/src/agent-loop.ts#L172-L330) | 无法确认再次进入主循环的条件及轮次钩子的作用。 |
| `stream` · `packages/agent/src/agent-loop.ts` | 251 | 250–252 | [172–330](https://github.com/earendil-works/pi/blob/e7eafcaa6663271ff9cd21c203113e31d07225a6/packages/agent/src/agent-loop.ts#L172-L330) | 仅从进入循环，不能证明接着会请求模型。 |
| `provider` · `packages/agent/src/agent-loop.ts` | 412 | 412–417 | [390–479](https://github.com/earendil-works/pi/blob/e7eafcaa6663271ff9cd21c203113e31d07225a6/packages/agent/src/agent-loop.ts#L390-L479) | 无法区分处理已有消息和真正调用外部流函数。 |

## DeepSeek Harness · 为什么 /compact 成功却没有摘要？

[打开功能图](../../index.html#atlas/harness/empty) · [图数据](../../examples/atlas/harness.flow.json) · [固定提交](https://github.com/deepseek-ai/deepseek-harness/tree/d87fa15ef2c744cab21b4684eb7bd3d882c36a39)

**Basic 后端空闲时只有一条开头的系统消息和一条用户提问。输入 /compact，命令成功就会有摘要吗？**

不会。命令成功并提示「No compactable history yet.」。保留预算是 0，仍会先保留末条，再排除开头的系统消息。没有可压缩内容就直接返回。假设词元数非负，计量结果与当前消息一致。

从 `empty.emptyReply` 开始。推荐按以下顺序核查。

- [`emptyReply` → `maintenance` → `idleOnly` → `returnJob` → `selectRegion` → `rangeInputs` → `tail` → `head`](../../index.html#atlas/harness/empty/emptyReply~maintenance~idleOnly~returnJob~selectRegion~rangeInputs~tail~head)

「关键代码」先展示 `emptyReply`、`selectRegion`、`tail`、`head` 中的 18 行。

推荐路径达到图内相同判定行的最小覆盖。

| 片段 | 判定行 | 展开范围 | 定义范围 | 删去可能造成的误读 |
| --- | --- | --- | --- | --- |
| `emptyReply` · `packages/compaction/command-compact/src/index.ts` | 68-69 | 68–69 | [60–80](https://github.com/deepseek-ai/deepseek-harness/blob/d87fa15ef2c744cab21b4684eb7bd3d882c36a39/packages/compaction/command-compact/src/index.ts#L60-L80) | 容易把后端返回的空值当成命令失败。 |
| `maintenance` · `packages/compaction/compaction-basic/src/index.ts` | 437,444 | 437–447 | [437–489](https://github.com/deepseek-ai/deepseek-harness/blob/d87fa15ef2c744cab21b4684eb7bd3d882c36a39/packages/compaction/compaction-basic/src/index.ts#L437-L489) | 无法确认命令走的是哪个后端，或该后端是否把维护任务的结果继续返回。 |
| `idleOnly` · `packages/core/agent-loop/src/agent.ts` | 201-202 | 201–202 | [201–222](https://github.com/deepseek-ai/deepseek-harness/blob/d87fa15ef2c744cab21b4684eb7bd3d882c36a39/packages/core/agent-loop/src/agent.ts#L201-L222) | 无法确认空闲检查如何影响命令能否执行。 |
| `returnJob` · `packages/core/agent-loop/src/agent.ts` | 212,214-216,219-221 | 212–222 | [201–222](https://github.com/deepseek-ai/deepseek-harness/blob/d87fa15ef2c744cab21b4684eb7bd3d882c36a39/packages/core/agent-loop/src/agent.ts#L201-L222) | 不能排除维护封装吞掉或重写压缩任务的返回值。 |
| `selectRegion` · `packages/compaction/compaction-basic/src/index.ts` | 448-451,453-454 | 448–454 | [437–489](https://github.com/deepseek-ai/deepseek-harness/blob/d87fa15ef2c744cab21b4684eb7bd3d882c36a39/packages/compaction/compaction-basic/src/index.ts#L437-L489) | 无法确认手动压缩传入的预算和提前返回位置。 |
| `rangeInputs` · `packages/compaction/compaction-basic/src/region.ts` | 118-121,123,126-129 | 118–130 | [118–156](https://github.com/deepseek-ai/deepseek-harness/blob/d87fa15ef2c744cab21b4684eb7bd3d882c36a39/packages/compaction/compaction-basic/src/region.ts#L118-L156) | 无法确认第三个参数的用途及历史列表和计量列表能否按相同索引比较。 |
| `tail` · `packages/compaction/compaction-basic/src/region.ts` | 132,134-136,138-140,142 | 132–142 | [118–156](https://github.com/deepseek-ai/deepseek-harness/blob/d87fa15ef2c744cab21b4684eb7bd3d882c36a39/packages/compaction/compaction-basic/src/region.ts#L118-L156) | 容易认为预算为零时最后一条消息也参与压缩。 |
| `head` · `packages/compaction/compaction-basic/src/region.ts` | 104-105 | 104–106 | [100–106](https://github.com/deepseek-ai/deepseek-harness/blob/d87fa15ef2c744cab21b4684eb7bd3d882c36a39/packages/compaction/compaction-basic/src/region.ts#L100-L106) | 无法确认系统消息是否占据第一条保留位置。 |

## DeepSeek-V3 · 一条回答结束，整批会停吗？

[打开功能图](../../index.html#atlas/deepseek/finished) · [图数据](../../examples/atlas/deepseek.flow.json) · [固定提交](https://github.com/deepseek-ai/DeepSeek-V3/tree/9b4e9788e4a3a731f7567338ed15d3ec549ce03b)

**同批两行都已读完提问，第一行先生成结束符。还有生成空间时，下一步会跳过这行计算吗？后续词元会显示吗？**

第二行还没完成时，第一行仍随整批进入下一次模型计算。整理输出时按每行的首个结束符截断，后续词元不会显示。

从 `finished.markEnd` 开始。推荐按以下顺序核查。

- [`markEnd` → `cursor`](../../index.html#atlas/deepseek/finished/markEnd~cursor)
- [`markEnd` → `trim` → `printAnswers`](../../index.html#atlas/deepseek/finished/markEnd~trim~printAnswers)

「关键代码」先展示 `markEnd`、`cursor`、`trim`、`printAnswers` 中的 18 行。

推荐路径达到图内相同判定行的最小覆盖。

| 片段 | 判定行 | 展开范围 | 定义范围 | 删去可能造成的误读 |
| --- | --- | --- | --- | --- |
| `markEnd` · `inference/generate.py` | 66-71 | 66–71 | [31–78](https://github.com/deepseek-ai/DeepSeek-V3/blob/9b4e9788e4a3a731f7567338ed15d3ec549ce03b/inference/generate.py#L31-L78) | 容易把每行的完成标记误读为任意一行结束就停止整批。 |
| `cursor` · `inference/generate.py` | 60-61 | 57–61 | [31–78](https://github.com/deepseek-ai/DeepSeek-V3/blob/9b4e9788e4a3a731f7567338ed15d3ec549ce03b/inference/generate.py#L31-L78) | 无法判断生成下一步时是否仍将所有行传给模型。 |
| `trim` · `inference/generate.py` | 73-78 | 72–78 | [31–78](https://github.com/deepseek-ai/DeepSeek-V3/blob/9b4e9788e4a3a731f7567338ed15d3ec549ce03b/inference/generate.py#L31-L78) | 不能确认每行在首个结束符处被截断，也不能确认整理后的列表确实返回。 |
| `printAnswers` · `inference/generate.py` | 150-152,154 | 150–154 | [81–158](https://github.com/deepseek-ai/DeepSeek-V3/blob/9b4e9788e4a3a731f7567338ed15d3ec549ce03b/inference/generate.py#L81-L158) | 只能断言函数返回的词元，不知道显示端是否确实使用这一结果。 |

## Redis · 同一个集合，为什么 GET 报错而 MGET 留空？

[打开功能图](../../index.html#atlas/redis/key) · [图数据](../../examples/atlas/redis.flow.json) · [固定提交](https://github.com/redis/redis/tree/83937c51afb53e1c69661c8e1533e0e19b896fe1)

**普通主库上有一个有效的集合键。GET 会返回空吗？MGET 会中止整批吗？**

GET 返回 WRONGTYPE。MGET 仅在该位置写入空值，继续处理其余键。前提为键存在且未过期，权限和参数检查已通过。

从 `key.getSpec`、`key.multiSpec` 开始。推荐按以下顺序核查。

- [`getSpec` → `getEntry` → `get` → `check` → `errorText`](../../index.html#atlas/redis/key/getSpec~getEntry~get~check~errorText)
- [`multiSpec` → `batch`](../../index.html#atlas/redis/key/multiSpec~batch)

「关键代码」先展示 `get`、`check`、`errorText`、`batch` 中的 21 行。

两条命令分别核对命令表和处理函数。GET 入口另有一层转发。共享对象集中初始化函数有 165 行，核对协议错误名仅需其中两行，整段长度不能代表实际必读量。

推荐路径达到图内相同判定行的最小覆盖。

| 片段 | 判定行 | 展开范围 | 定义范围 | 删去可能造成的误读 |
| --- | --- | --- | --- | --- |
| `getSpec` · `src/commands/get.json` | 2,8 | 2–8 | [2–55](https://github.com/redis/redis/blob/83937c51afb53e1c69661c8e1533e0e19b896fe1/src/commands/get.json#L2-L55) | 仅凭函数名无法确认普通 GET 实际登记了哪个入口。 |
| `getEntry` · `src/t_string.c` | 337-338 | 337–339 | [337–339](https://github.com/redis/redis/blob/83937c51afb53e1c69661c8e1533e0e19b896fe1/src/t_string.c#L337-L339) | 不能确认已登记的 GET 入口会调用通用字符串读取函数。 |
| `get` · `src/t_string.c` | 326,329-330 | 326–334 | [323–335](https://github.com/redis/redis/blob/83937c51afb53e1c69661c8e1533e0e19b896fe1/src/t_string.c#L323-L335) | 看不到 GET 要求字符串及失败后立即退出的条件。 |
| `check` · `src/object.c` | 595-597 | 595–599 | [593–600](https://github.com/redis/redis/blob/83937c51afb53e1c69661c8e1533e0e19b896fe1/src/object.c#L593-L600) | 容易把 C_ERR 当成发给客户端的错误。 |
| `errorText` · `src/server.c` | 1841-1842 | 1841–1842 | [1825–1989](https://github.com/redis/redis/blob/83937c51afb53e1c69661c8e1533e0e19b896fe1/src/server.c#L1825-L1989) | 单凭共享对象名，不能证实协议里的错误前缀。 |
| `multiSpec` · `src/commands/mget.json` | 2,8 | 2–8 | [2–62](https://github.com/redis/redis/blob/83937c51afb53e1c69661c8e1533e0e19b896fe1/src/commands/mget.json#L2-L62) | 无法排除 MGET 逐个复用 GET 入口的猜测。 |
| `batch` · `src/t_string.c` | 546-558 | 546–558 | [543–559](https://github.com/redis/redis/blob/83937c51afb53e1c69661c8e1533e0e19b896fe1/src/t_string.c#L543-L559) | 看不到非字符串的空值位置和循环结尾，可能误判为直接退出。 |

## MySQL · 只返回两行，为什么要取五行结果？

[打开功能图](../../index.html#atlas/mysql/skip) · [图数据](../../examples/atlas/mysql.flow.json) · [固定提交](https://github.com/mysql/mysql-server/tree/500c3117e6f638043c4fea8aacf17d63a8d07de6)

**偏移量大于零时，分页迭代器何时跳行？途中读到末尾和读错会返回相同信号吗？**

下游初始化成功时，Init 只设置待跳行标记。首次 Read 逐行跳过，读到末尾原样交回 -1，读取失败原样交回 1。本题跟到迭代器返回，执行器还要检查线程状态。

从 `skip.firstRead` 开始。推荐按以下顺序核查。

- [`firstRead` → `arm`](../../index.html#atlas/mysql/skip/firstRead~arm)
- [`firstRead` → `advance` → `contract`](../../index.html#atlas/mysql/skip/firstRead~advance~contract)

「关键代码」先展示 `firstRead`、`arm`、`advance`、`contract` 中的 20 行。

头文件注释把跳行放在 Init，该版本实际推迟到首次 Read。第 137–143 行仅解释批处理的时机，不包含额外判断。可另查 headerNote。实际取数的子迭代器由执行计划选择，逻辑行数不能推出磁盘读取次数。

推荐路径达到图内相同判定行的最小覆盖。

| 片段 | 判定行 | 展开范围 | 定义范围 | 删去可能造成的误读 |
| --- | --- | --- | --- | --- |
| `firstRead` · `sql/iterators/composite_iterators.cc` | 130-131,134 | 130–136 | [130–190](https://github.com/mysql/mysql-server/blob/500c3117e6f638043c4fea8aacf17d63a8d07de6/sql/iterators/composite_iterators.cc#L130-L190) | 不清楚初始计数为何能让首次读取进入跳行分支。 |
| `arm` · `sql/iterators/composite_iterators.cc` | 116-122,127-128 | 116–128 | [116–128](https://github.com/mysql/mysql-server/blob/500c3117e6f638043c4fea8aacf17d63a8d07de6/sql/iterators/composite_iterators.cc#L116-L128) | 容易误信头文件第 106 行，把跳行放在初始化阶段。 |
| `advance` · `sql/iterators/composite_iterators.cc` | 144-146,149 | 144–150 | [130–190](https://github.com/mysql/mysql-server/blob/500c3117e6f638043c4fea8aacf17d63a8d07de6/sql/iterators/composite_iterators.cc#L130-L190) | 可能误以为偏移量支持直接定位，或把提前结束和读取失败合并。 |
| `contract` · `sql/iterators/row_iterator.h` | 110,112,114,116 | 109–116 | [104–116](https://github.com/mysql/mysql-server/blob/500c3117e6f638043c4fea8aacf17d63a8d07de6/sql/iterators/row_iterator.h#L104-L116) | 无法从变量名确认项目内虚方法的三个返回码。 |

## Cover Atelier · AVIF 导出停在 58%，取消还来得及吗？

[打开功能图](../../index.html#atlas/cover/encode) · [图数据](../../examples/atlas/cover.flow.json) · [固定提交](https://github.com/Hubujiu/cover-atelier/tree/fc3b12b3a944f45b5a1d19963e29307d95b120fb)

**AVIF 已收到估时。主线程接下来先执行取消回调，整图成功消息即使随后到达，会提示什么、还会下载吗？哪段实现决定谁生效？**

提示「已取消 AVIF 导出」，不会发起下载。估时只更新进度。主线程的 finish 只接受第一次结束事件。取消先到会移除监听、终止 Worker 并以 AbortError 拒绝，等待编码结果的代码不会继续点击下载链接。

从 `encode.encodeCall` 开始。推荐按以下顺序核查。

- [`encodeCall` → `estimateMessage`](../../index.html#atlas/cover/encode/encodeCall~estimateMessage)
- [`encodeCall` → `finalMessage` → `finish` → `abortName`](../../index.html#atlas/cover/encode/encodeCall~finalMessage~finish~abortName)
- [`encodeCall` → `finalMessage` → `finish` → `noticeMap`](../../index.html#atlas/cover/encode/encodeCall~finalMessage~finish~noticeMap)
- [`encodeCall` → `click`](../../index.html#atlas/cover/encode/encodeCall~click)

「关键代码」先展示 `encodeCall`、`finish`、`noticeMap`、`click` 中的 26 行。

只看一次 AVIF 导出。假设取消回调实际触发，页面仍在，无其他错误、卸载或提示覆盖。后台完成编码的时刻与主线程处理成功消息的时刻需要区分。

推荐路径达到图内相同判定行的最小覆盖。

| 片段 | 判定行 | 展开范围 | 定义范围 | 删去可能造成的误读 |
| --- | --- | --- | --- | --- |
| `encodeCall` · `src/lib/exportCover.ts` | 213-214,218-223 | 211–225 | [163–242](https://github.com/Hubujiu/cover-atelier/blob/fc3b12b3a944f45b5a1d19963e29307d95b120fb/src/lib/exportCover.ts#L163-L242) | 看不出估时只更新进度，也无法确认必须等待编码成功后才有下载数据。 |
| `estimateMessage` · `src/lib/avifEncoder.ts` | 59-60,65 | 57–66 | [30–96](https://github.com/Hubujiu/cover-atelier/blob/fc3b12b3a944f45b5a1d19963e29307d95b120fb/src/lib/avifEncoder.ts#L30-L96) | 无法确认估时分支仅调用进度回调后返回，可能误判它已结束等待。 |
| `finalMessage` · `src/lib/avifEncoder.ts` | 68-69,77 | 68–77 | [30–96](https://github.com/Hubujiu/cover-atelier/blob/fc3b12b3a944f45b5a1d19963e29307d95b120fb/src/lib/avifEncoder.ts#L30-L96) | 无法确认整图成功也受同一结束逻辑控制，或取消的监听器是谁。 |
| `finish` · `src/lib/avifEncoder.ts` | 45-52,55 | 45–55 | [30–96](https://github.com/Hubujiu/cover-atelier/blob/fc3b12b3a944f45b5a1d19963e29307d95b120fb/src/lib/avifEncoder.ts#L30-L96) | 不清楚先到者如何排除迟到者，也无法判定取消是直接返回还是拒绝。 |
| `abortName` · `src/lib/avifEncoder.ts` | 25-27 | 24–28 | [24–28](https://github.com/Hubujiu/cover-atelier/blob/fc3b12b3a944f45b5a1d19963e29307d95b120fb/src/lib/avifEncoder.ts#L24-L28) | 无法确认创建的错误类型和名称是否匹配界面判断。 |
| `noticeMap` · `src/components/EditorShell.tsx` | 105,107-110 | 105–114 | [92–124](https://github.com/Hubujiu/cover-atelier/blob/fc3b12b3a944f45b5a1d19963e29307d95b120fb/src/components/EditorShell.tsx#L92-L124) | 可能将内部错误文案误当成展示给用户的取消提示。 |
| `click` · `src/lib/exportCover.ts` | 233,235-236,238 | 231–241 | [163–242](https://github.com/Hubujiu/cover-atelier/blob/fc3b12b3a944f45b5a1d19963e29307d95b120fb/src/lib/exportCover.ts#L163-L242) | 无法确认发起下载时是否必须用到成功编码后生成的文件数据。 |

## Google Java Format · 列出待调整的文件，检查就会失败吗？

[打开功能图](../../index.html#atlas/java/policy) · [图数据](../../examples/atlas/java.flow.json) · [固定提交](https://github.com/google/google-java-format/tree/fe9abad423097aebcc1f2a3c8815a746f253f452)

**同一个 A.java，格式化前后文本不同。--dry-run 输出什么，会改文件吗？加 --set-exit-if-changed 后，Main.formatFiles 的返回值怎样变？**

两次都仅输出文件路径 A.java 和换行，原文件不变。单独检查返回 0。再开启差异退出选项，结果标记改为 false，返回 1。

从 `policy.status` 开始。推荐按以下顺序核查。

- [`status` → `sameText`](../../index.html#atlas/java/policy/status~sameText)
- [`status` → `flags` → `defaults`](../../index.html#atlas/java/policy/status~flags~defaults)
- [`status` → `initial`](../../index.html#atlas/java/policy/status~initial)
- [`status` → `write` → `conflict`](../../index.html#atlas/java/policy/status~write~conflict)
- [`status` → `print` → `path`](../../index.html#atlas/java/policy/status~print~path)
- [`status` → `code`](../../index.html#atlas/java/policy/status~code)

「关键代码」先展示 `status`、`write`、`print`、`code` 中的 11 行。

假定合法选项均在文件名前且正确传入，单文件读入、格式化、输出和任务收尾均正常。这里判断 formatFiles 的返回值，命令行入口的委派路径可以另查。

推荐路径达到图内相同判定行的最小覆盖。

| 片段 | 判定行 | 展开范围 | 定义范围 | 删去可能造成的误读 |
| --- | --- | --- | --- | --- |
| `status` · `core/src/main/java/com/google/googlejavaformat/java/Main.java` | 182-184 | 182–185 | [132–210](https://github.com/google/google-java-format/blob/fe9abad423097aebcc1f2a3c8815a746f253f452/core/src/main/java/com/google/googlejavaformat/java/Main.java#L132-L210) | 可能把输出路径等同于失败，漏掉两个条件必须同时成立。 |
| `sameText` · `core/src/main/java/com/google/googlejavaformat/java/FormatFileCallable.java` | 40 | 39–41 | [39–41](https://github.com/google/google-java-format/blob/fe9abad423097aebcc1f2a3c8815a746f253f452/core/src/main/java/com/google/googlejavaformat/java/FormatFileCallable.java#L39-L41) | 不能确认比较的是输入输出文本，容易误以为文件已写入。 |
| `flags` · `core/src/main/java/com/google/googlejavaformat/java/CommandLineOptionsParser.java` | 118-119,121-122 | 118–123 | [41–133](https://github.com/google/google-java-format/blob/fe9abad423097aebcc1f2a3c8815a746f253f452/core/src/main/java/com/google/googlejavaformat/java/CommandLineOptionsParser.java#L41-L133) | 不能确认两个命令参数设置的是哪两个独立开关。 |
| `defaults` · `core/src/main/java/com/google/googlejavaformat/java/CommandLineOptions.java` | 195 | 194–195 | [194–195](https://github.com/google/google-java-format/blob/fe9abad423097aebcc1f2a3c8815a746f253f452/core/src/main/java/com/google/googlejavaformat/java/CommandLineOptions.java#L194-L195) | 不能判断只开检查时差异退出是否默认启用。 |
| `initial` · `core/src/main/java/com/google/googlejavaformat/java/Main.java` | 138 | 138 | [132–210](https://github.com/google/google-java-format/blob/fe9abad423097aebcc1f2a3c8815a746f253f452/core/src/main/java/com/google/googlejavaformat/java/Main.java#L132-L210) | 不能确认未开启差异退出时结果标记的初始值。 |
| `write` · `core/src/main/java/com/google/googlejavaformat/java/Main.java` | 186,191 | 186–191 | [132–210](https://github.com/google/google-java-format/blob/fe9abad423097aebcc1f2a3c8815a746f253f452/core/src/main/java/com/google/googlejavaformat/java/Main.java#L132-L210) | 看不到写回操作由哪个条件控制。 |
| `conflict` · `core/src/main/java/com/google/googlejavaformat/java/Main.java` | 278-279 | 278–281 | [244–282](https://github.com/google/google-java-format/blob/fe9abad423097aebcc1f2a3c8815a746f253f452/core/src/main/java/com/google/googlejavaformat/java/Main.java#L244-L282) | 不能排除写回参数和检查参数同时生效。 |
| `print` · `core/src/main/java/com/google/googlejavaformat/java/Main.java` | 197-199,201-202 | 197–203 | [132–210](https://github.com/google/google-java-format/blob/fe9abad423097aebcc1f2a3c8815a746f253f452/core/src/main/java/com/google/googlejavaformat/java/Main.java#L132-L210) | 会把打印路径与输出格式化源码混淆。 |
| `path` · `core/src/main/java/com/google/googlejavaformat/java/Main.java` | 174-175 | 173–176 | [132–210](https://github.com/google/google-java-format/blob/fe9abad423097aebcc1f2a3c8815a746f253f452/core/src/main/java/com/google/googlejavaformat/java/Main.java#L132-L210) | 无法判断输出路径来自哪个任务结果。 |
| `code` · `core/src/main/java/com/google/googlejavaformat/java/Main.java` | 209 | 209 | [132–210](https://github.com/google/google-java-format/blob/fe9abad423097aebcc1f2a3c8815a746f253f452/core/src/main/java/com/google/googlejavaformat/java/Main.java#L132-L210) | 不能将布尔结果对应到 0 和 1。 |

## 可重复核查

精确搜索只用于评审。每次选择一个尚未覆盖的行号，分别加入可覆盖它的片段。若还没有从业务节点进入这些片段的路径，继续补齐入口或连接片段。已用行数加上未覆盖的判定行是代价下界。若无法优于现有结果就停止这条分支。单题上限为 128 个片段、128 个判定行和 10,000 个搜索状态，超出时报告需要拆题，不再声称求得最小值。

例如，直接可达的 6 行片段包含关键第 4 行。另一处恰好只显示这一行，却必须先通过另一文件的 12 行片段。两条路径总代价分别为 6 和 13 行。若显示范围是同一文件的 1–3 与 3–5 行，去重后共 5 行。可运行[小图测试](../../tests/atlas-evaluation.test.mjs)，其中 150 个固定种子小图逐一与全子集枚举结果比对。

在仓库根目录使用 Node.js 24。默认读取 [评审清单](questions.json)、图与归档片段，核验版本、摘要、锚点、关联路径和行号。无需运行目标仓库。补充本地 Git 检出后可复核原始文件、提取结果和整文件摘要。每个检出应与对应图的固定提交完全一致。

```sh
node scripts/atlas-evaluation.mjs --check
node scripts/atlas-evaluation.mjs --brief
node scripts/atlas-evaluation.mjs --json
node --test tests/atlas-evaluation.test.mjs
node scripts/atlas-evaluation.mjs --graph mysql --repo mysql=/path/to/mysql
```
