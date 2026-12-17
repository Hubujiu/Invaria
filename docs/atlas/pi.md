# Pi · 工具被拦截，模型为何仍然继续

[功能图](../../examples/atlas/pi.flow.json)取自 [Pi 的核心库](https://github.com/earendil-works/pi/tree/e7eafcaa6663271ff9cd21c203113e31d07225a6/packages/agent)。旧仓库地址 badlogic/pi-mono 已指向 earendil-works/pi。代码片段和 MIT 许可全文见[离线快照](../../vendor/atlas/pi.json)。

**拦截某一项和结束整批是两个决定。** 假设配置和各工具均未要求串行，本批走并行路径。第一项被拦并要求结束，另一项正常执行且未要求结束。没有追加消息或其他轮次干预时，Pi 会把结果交给模型，再发起一轮请求。是否得到有效回答还取决于模型服务。

| 查证顺序 | 片段与含义 |
| --- | --- |
| 一份回执 | [拦截分支](https://github.com/earendil-works/pi/blob/e7eafcaa6663271ff9cd21c203113e31d07225a6/packages/agent/src/agent-loop.ts#L754-L763)把错误和终止标记分开处理。 |
| 一批回执 | [并行批次](https://github.com/earendil-works/pi/blob/e7eafcaa6663271ff9cd21c203113e31d07225a6/packages/agent/src/agent-loop.ts#L656-L660)调用[聚合判断](https://github.com/earendil-works/pi/blob/e7eafcaa6663271ff9cd21c203113e31d07225a6/packages/agent/src/agent-loop.ts#L690-L692)。每一项都要求结束时才返回真。 |
| 结果交给谁 | [工具分派](https://github.com/earendil-works/pi/blob/e7eafcaa6663271ff9cd21c203113e31d07225a6/packages/agent/src/agent-loop.ts#L525-L533)检查配置和每个工具的执行要求。有一项要求串行就改走串行，其余情况直接返回并行批次的结果。 |
| 当轮能否结束 | [主循环](https://github.com/earendil-works/pi/blob/e7eafcaa6663271ff9cd21c203113e31d07225a6/packages/agent/src/agent-loop.ts#L276-L281)把整批决定取反。[轮末钩子](https://github.com/earendil-works/pi/blob/e7eafcaa6663271ff9cd21c203113e31d07225a6/packages/agent/src/agent-loop.ts#L295-L308)若明确要求结束就直接返回。本题中没有这项干预，末尾重置的只是额外的继续指令。 |
| 下一轮 | [继续条件](https://github.com/earendil-works/pi/blob/e7eafcaa6663271ff9cd21c203113e31d07225a6/packages/agent/src/agent-loop.ts#L192-L196)仍满足，程序会再次[请求回复](https://github.com/earendil-works/pi/blob/e7eafcaa6663271ff9cd21c203113e31d07225a6/packages/agent/src/agent-loop.ts#L250-L252)，并[调用模型流函数](https://github.com/earendil-works/pi/blob/e7eafcaa6663271ff9cd21c203113e31d07225a6/packages/agent/src/agent-loop.ts#L412-L417)。 |

### 可选核查

**请求前还有别的退出条件吗？** 从[循环入口](https://github.com/earendil-works/pi/blob/e7eafcaa6663271ff9cd21c203113e31d07225a6/packages/agent/src/agent-loop.ts#L192-L196)到[模型请求](https://github.com/earendil-works/pi/blob/e7eafcaa6663271ff9cd21c203113e31d07225a6/packages/agent/src/agent-loop.ts#L250-L252)，主循环在正常路径上没有另一处主动 `return`。图中可以逐段查看[下一轮配置](https://github.com/earendil-works/pi/blob/e7eafcaa6663271ff9cd21c203113e31d07225a6/packages/agent/src/agent-loop.ts#L197-L209)、[队列检查](https://github.com/earendil-works/pi/blob/e7eafcaa6663271ff9cd21c203113e31d07225a6/packages/agent/src/agent-loop.ts#L210-L218)、[消息追加](https://github.com/earendil-works/pi/blob/e7eafcaa6663271ff9cd21c203113e31d07225a6/packages/agent/src/agent-loop.ts#L219-L225)、[请求准备](https://github.com/earendil-works/pi/blob/e7eafcaa6663271ff9cd21c203113e31d07225a6/packages/agent/src/agent-loop.ts#L226-L237)和[模型设置](https://github.com/earendil-works/pi/blob/e7eafcaa6663271ff9cd21c203113e31d07225a6/packages/agent/src/agent-loop.ts#L238-L249)。其中 [declareToolChanges](https://github.com/earendil-works/pi/blob/e7eafcaa6663271ff9cd21c203113e31d07225a6/packages/agent/src/agent-loop.ts#L342-L372) 的返回值只是要追加的消息列表。这里假设轮末钩子未要求结束，准备钩子和事件处理正常返回，没有取消、异常或额外消息。

**两份回执怎样汇合？** 从整批判断点开“有错误回执和实际调用时如何汇合？”。被拦的项[直接放入回执](https://github.com/earendil-works/pi/blob/e7eafcaa6663271ff9cd21c203113e31d07225a6/packages/agent/src/agent-loop.ts#L600-L619)，放行的项[先放入待执行函数](https://github.com/earendil-works/pi/blob/e7eafcaa6663271ff9cd21c203113e31d07225a6/packages/agent/src/agent-loop.ts#L622-L644)。[汇合处](https://github.com/earendil-works/pi/blob/e7eafcaa6663271ff9cd21c203113e31d07225a6/packages/agent/src/agent-loop.ts#L646-L658)才启动这些函数，按输入顺序收齐回执。结束判断读取整组回执，模型收到的是由这些回执生成的[工具消息](https://github.com/earendil-works/pi/blob/e7eafcaa6663271ff9cd21c203113e31d07225a6/packages/agent/src/agent-loop.ts#L933-L947)。

[仓库中的混合批次用例](https://github.com/earendil-works/pi/blob/e7eafcaa6663271ff9cd21c203113e31d07225a6/packages/agent/test/agent-loop.test.ts#L1964-L2020)用模拟流表达了这一预期。这里仅查阅测试代码。

若要理解参数为什么能通过检查，可沿工具预检进入本仓 pi-ai 包的校验器，再进入 pi-schema 的转换与检查实现。包名含作用域仍可能对应同一个仓库。实际工具由调用方注册，名称相同不足以确定具体执行了什么。
