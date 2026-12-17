# 从一个共享名额到全部可达状态

[打开状态图](../index.html#formal/risk/ABAB/4)。两个不同的请求都读到 1，各自写回 0，余量没有变负，成功数却变成了 2。选中最右侧的反例可以直接看到暂停前的读取、`await`、旧值判断和写回。点击“对照条件扣减”保留同一调度，比较第二次提交在哪里被拒绝。

## 什么由谁负责

- [阅读技能](../skills/invaria-flow/SKILL.md)只需要给出入口、条件、结果、源码位置与必要的依赖。普通仓库无需数据库、业务运行记录、Java、TLA+ 或 TLC。独立阅读器支持 `--no-formal`，完全跳过本目录。
- [模型](spec/SharedLimit.tla)只关心两个请求如何共享一份额度。没有 SKU、数据库、锁实现或业务回放输入。TLC 的职责是枚举这个有限模型，并在具体配置下检查性质。
- [静态映射](static.mjs)在固定声明体内核对 JavaScript 词法单元、暂停点、判定和写入，再核对文件 SHA-256。源代码和模型动作之间的抽象由人选择。静态匹配不能证明产品在所有运行环境下等价于模型。
- [源码动作提取](effects.mjs)从限定语法中读出变量是来自暂停前的快照还是恢复后的当前值，区分比较阈值、写入基数和冲突时的重查。提取器不接收策略名、模型结论或文件哈希。它按源代码推导每条边的新余量、读数、程序位置和成功集合，再与 TLC 输出逐项对照。
- [状态图读取器](graph.mjs)直接解析 TLC 的 DOT，用独立检查核对每条转换和每个严格检查的反例。缺失边、不可达节点、额外动作或证据不一致都会报错。它不会凭源码猜出缺失的状态。
- [阅读页面](view.js)从状态选到达这一步的动作，从动作查看必要的函数片段、TLA+ 定义、检查记录和适用范围。界面把相同状态合并，同时在地址中保留策略、调度、位置和选中的依据。

## 先从图上读

1. [ABAB，双方拿到旧读数](../index.html#formal/risk/ABAB/2)。先点 S4，再点它的两条出边。S7 表示 A 成功，S8 表示 B 成功。两者的读数、余量、成功数相同，成功者和程序位置不同，不能合并。
2. [旧值写回的反例](../index.html#formal/risk/ABAB/4)。S11 可由 S7 经 B 成功到达，也可由 S8 经 A 成功到达。点击进入边能在同一状态下看见不同的触发请求。点击代码中暂停前的行，可回到该请求的读取状态。
3. [同步条件扣减](../index.html#formal/fixed/ABAB/4)。提交时的判断看到 0。点“提交时调用”核对调用方，再点“当前值检查”查看 `memoryStock.take` 本身。
4. [分步原子减](../index.html#formal/split/ABAB/4/checks)让余量降至 −1。[比较并交换](../index.html#formal/cas/ABAB/4)在值改变时只更新预期值。再前进一步，看到重查后拒绝。

### 状态和时间

`Clients = 1..2`，图上分别记作 A、B。初始量 1，每次请求量 1，请求标识不同。`left` 表示当前余量，`granted` 表示成功的请求集合。`seen` 是各自最近取得的值，−1 表示尚未读，图中写作“–”。`pc` 是程序位置，0 表示尚未开始，1 表示读后暂停，2 表示已结束，3 表示 CAS 冲突后待重查。图中的 ✓、×、↻ 分别表示成功、拒绝和重查。

一次调度只指定每个请求的首次读取和再次恢复。允许两个调用独立启动和恢复，保留各自先读后恢复的顺序。4 个位置中选 2 个给 A，剩下的给 B，共 C(4,2) = 6 种。AABB 与 BBAA 是串行的，ABAB、ABBA、BAAB、BABA 让两次读取都发生在第一次提交前。每种顺序的次数不代表现实中的概率。

S 编号是状态标识，时间方向以箭头为准。两个历史可以到达同一个状态。特别是 CAS 失败后 `seen` 已更新，重查所得终态可以和某条更短的串行路径合并。图保留 1 次额外的内部动作。此时外部请求已经终止，无其他可选动作。图中的拒绝和前一步 CAS 失败属于同一次同步恢复。

### 实现和前提

| 配置 | 对应源码与动作 | 保护范围 |
| --- | --- | --- |
| [risk](spec/risk.cfg) | Orbit Shop `6443a500a` 的 `reserve.mjs` 第 4–9 行。读取后等待，回调依据旧值判断再写回旧值减一 | 同步回调中没有再次确认旧值是否仍然有效 |
| [fixed](spec/fixed.cfg) | Orbit Shop `a82bf1a6e` 的 `reserve.mjs` 第 4–6 行调用 `memory.mjs` 第 11–15 行的 `take` | 用当前数量检查并扣减，在同一事件循环的一段同步逻辑中生效 |
| [base](spec/base.cfg) | Orbit Shop `dba4fc461` 的 `reserve.mjs` 第 4–9 行。恢复后在回调内重读、判断和写入 | 同上，重读和写入之间没有异步或重入 |
| [split](spec/split.cfg) | [ReservedStock.split](../examples/lens-atomic.mjs) 第 16–24 行。先通过 `canDebit` 得到 `allowed`，暂停后复用它，最后执行 `Atomics.sub` | 读取和减法分别是原子的，整个判定与写入之间可以交错 |
| [cas](spec/cas.cfg) | [ReservedStock.cas](../examples/lens-atomic.mjs) 第 26–35 行。`compareExchange` 成功才改值，失败后将实际值赋给 `seen` 并重查 | 成功的比较并交换是线性化点。保护范围是一个共享整数 |

前三个配置有意选择固定版本的纯内存适配器。两次调用共享同一个 `memoryStock`，`onRead` 可以分别返回待恢复的 Promise，`once` 同步执行回调。实际使用哪个适配器、能否独立控制恢复顺序属于建模前提，不能据此判定线上注入了哪个实现。模型不依赖 SQLite，也不读取前一轮 SQLite 实测文件或在本机执行业务逻辑。

后两个配置使用同一 `ReservedStock` 实例的两个生成器，只有 `yield` 对外提供暂停点。`split` 的判断实际发生在暂停前。因为 `canDebit` 是纯函数且请求量固定，模型用保存的 `seen` 等价表示 `allowed`。这并不表示恢复后运行了一次新的检查。CAS 的 `Retry` 是同一调用中的抽象状态，实际代码并未新增暂停。

上述假设不涉及同号请求重放、第三个写入者、归还、外部服务、异常、进程崩溃或动态替换方法。没有推断跨对象或跨服务的原子性。词法分析对这几个固定版本只接受受支持的词法与结构。模板字面量、正则、陌生语法、变更的条件或额外暂停点会使绑定失效，页面只保留模型结论并提示无法确认源码。它没有为任意仓库自动生成形式化证明。

独立提取器保留 JavaScript 换行对语义的影响。`return`、`throw`、`yield`、`async` 后及箭头 `=>` 前的受限换行会导致拒绝，包括注释中的换行、CR、LF、CRLF、U+2028 和 U+2029。`return` 与返回值分行时，自动分号插入可能使函数提前返回。CAS 冲突需要重新赋值，快照必须是可写的 `let` 绑定。遮蔽数量参数、接收者或关键函数的局部名称、意外的异步方法与额外模块初始化也会被拒绝。这些拒绝意味着当前抽象不适用，不表示源码必然错误。检查范围限定为列出的声明和调用形式，不提供完整的 JavaScript 语法或作用域分析。

## 结果和复核

| 配置 | 不同可达状态 | 转换 | 超额顺序 | 出现反例的性质 |
| --- | ---: | ---: | ---: | --- |
| risk | 13 | 14 | 4 / 6 | NoOversell、Conservation |
| fixed | 14 | 14 | 0 / 6 | 无 |
| base | 14 | 14 | 0 / 6 | 无 |
| split | 13 | 14 | 4 / 6 | NoOversell、NonNegative |
| cas | 14 | 16 | 0 / 6 | 无 |

`NoOversell` 要求成功次数 ≤ 1。`NonNegative` 要求当前余量 ≥ 0。`Conservation` 要求余量加成功次数等于 1。单独检查其中任何一项都不足以说明完整行为。`NoStuck` 要求未结束时至少有一个动作可执行。终态不再需要向外转换，因此配置关闭默认死锁检查，另以 `NoStuck` 核对未结束状态。

每个配置独立运行 4 次，共 20 次。第一遍只检查 `NoStuck` 并用 `-dump dot,actionlabels` 导出全部状态与边。其余三遍分别检查一个安全性质。发现反例时退出码应为 12，未发现时为 0。以图上逐状态计算的违例集合、TLC 日志、退出码和轨迹相互核对。TLC 2.19 在 `-continue` 模式下可能输出违例后仍返回 0，因而此流程不用该开关，也不把首次失败就停止的搜索当作全图。

[导出证据](evidence/tlc.json)保留 TLA+ Tools v1.7.4 中的 TLC 2.19 报告摘录、退出码、配置与模型摘要和完整 DOT。没有保留 PID、机器路径与运行时间。状态及转换来自 TLC，构建器沿现有边遍历得出全部顺序。若需要检查本地文件是否与证据一致，应在项目根目录运行以下命令。

### 阅读、构建与测试

Node.js 24 即可。默认构建将已保存的状态并入阅读器。第一条命令仅构建普通读码页面。

```sh
node scripts/build-atlas.mjs output/reading-only.html --no-formal
node scripts/build-atlas.mjs output/Invaria-reader.html
node --test tests/formal.test.mjs
```

可选浏览器走查需要 Python、Playwright 和 Chromium。它通过只读路由把同一个文件交给浏览器，其他网络请求会令测试失败。

```sh
python tests/formal-browser.py --file output/Invaria-reader.html
```

### 单独复算数学模型

只需 Node.js、Java 和固定版 TLC，无需恢复示例仓库。下载脚本会核验 SHA-256。已有同一版本的 JAR 也可以通过环境变量 `INVARIA_TLC_JAR` 指定其绝对路径。

```sh
node scripts/get-tlc.mjs
node formal/generate.mjs --check --tlc-only
```

### 单独核对源码

以下 `--sources-only` 步骤仅适用于含 Orbit Shop 固定 Git 对象的完整源码包。轻量工具包只需 `--tlc-only` 就能复算模型，而 `node --test tests/formal.test.mjs` 在两个包中都可核对已保存的代码、转换、反例和输入摘要。

[内置源码片段](evidence/orbit.json)来自三个固定 Git 提交的 `src/inventory/reserve.mjs` 与同一份 `src/inventory/memory.mjs`。下面的步骤只读取 Git 对象，不启动示例应用。已有 `orbit-shop/` 时可跳过恢复命令。

```sh
node scripts/restore-demo.mjs
node formal/generate.mjs --check --sources-only
```

需要同时复核两类输入时执行 `node formal/generate.mjs --check`。仅在人工复核了新的抽象、代码和摘要后，才用 `--write` 更新证据。本模块不会在技能运行时自动调用以上命令。

