# Invaria 0.8 的实测与边界

> 历史记录。下文的命令、能力边界和测量均以提交 `5ff41c9cdf404496374365d967ac8697caadfcfd` 为准，请在对应检出中复现。[M1 现行接口](../usage.md) 默认全仓索引，[当前评测](../../eval/run/README.md) 单列。

以 [main 的 2c430d8](https://github.com/Hubujiu/Invaria/tree/2c430d88ac551133351e3e3a5d8aab63e73bf16a) 为基线。以下分别衡量 CLI 的维护量和开销、回答与参考的一致程度、引文能否还原。**Invaria 提供源码并校验引用，AI 给出判断。**

本页保留轻量版的基线。查看[Phase 1 结构索引评测](index.md)，可比较相同输入下的 0.7、轻量版和可选索引，包含冷启动成本、增量重建、失败样例和适用范围。

## 工具开销

| 指标 | 0.7.0 | 0.8.0 |
| --- | ---: | ---: |
| 运行文件数 | 207 | 8 |
| 运行代码行数 | 37,575 | 675 |
| 含测试、脚本、示例与上游切片的源码行数 | 89,989 | 5,682 |
| 直接 npm 依赖 | 8 | 0 |
| 查询全部接口的输出 token | 33,694 | 2,147 |
| 搜索一个固定短语 | 253.9 ms | 69.7 ms |
| 读取相同 8 行 | 243.3 ms | 72.1 ms |
| 读取 5 段共 49 行 | 5 次，1,270.8 ms | 1 次，71.9 ms |
| 上述 5 段的进程峰值内存 | 55,660 KiB | 33,940 KiB |
| 上述 5 段的输出 | 2,540 字节，801 token | 2,160 字节，644 token |

[原始统计](benchmark.json)由[基准脚本](../../scripts/benchmark.mjs)生成。Linux、Node.js 24.22.3。运行文件按 `compiler`、`src`、`integrations` 下的 JS、MJS、Python、CSS、HTML、Shell 统计换行符，含空行和注释，排除测试、评测和依赖。旧版依赖含 2 个必需、3 个可选、3 个开发依赖。运行代码减少 **98.2%**，其中包括移除整套自动分析、门禁和可视化功能。其余测试、样本和历史数据不计入这组代码行数。

整库源码另从两个干净的 Git 源码归档统计，减少 **93.7%**。在解压目录用 `wc -l` 汇总所有带扩展名的文件，跳过 `docs/`、Git 配置、Markdown、JSON、YAML 和锁文件。两版均保留了多语言样例和 Saleor、Rust 上游切片。

两个版本读取同一个 `examples/market` 副本。旧版预先执行 `sync`，不计入时间。每项预热一次后交替先后顺序测 16 轮，每次调用都启动新进程。核对首次搜索坐标和返回的源码内容。耗时为每轮调用时间之和的中位数，峰值为各轮最大进程 RSS 的中位数。token 以 `o200k_base` 编码标准输出。单段读取均为 153 token。接口定义变小也与支持的命令变少有关。实际开销随机器、仓库和范围变化，新版每次调用会重新读取选定范围。

在 Linux 的 Node.js 24.8.0 和 24.22.3 下各通过 80 项测试，未跳过。后者运行 `npm run test:coverage`，8 个运行文件的行、函数和分支覆盖率均为 100%。这只说明新接口在该测试集中的执行情况。旧版 [1,608 项测试和 215 项功能验收](https://github.com/Hubujiu/Invaria/blob/2c430d88ac551133351e3e3a5d8aab63e73bf16a/docs/gate/README.md)涵盖已退出的旧功能，没有折算为新版成绩。未在 GitHub 上运行工作流或验证远端合并保护。

## 从同一批入口读源码

本次由当前 AI 通过 Invaria 的只读方法读源码并写出判断，没有调用外部模型服务。评测脚本只回放冻结的答案、核对文件与标注，运行脚本不会再生成分析。它们不随 CLI 安装。

沿用 0.7 已公开的项目、提交、入口位置、候选集合、资源范围及既有 AI 标注。部分历史结果在阅读前已知，两个单独的示例先行核对过。其余资源答案和分派答案分别在逐项对照前固定。**这是已知样本上的回放**。不能据此估计新项目的准确率、自动发现能力、模型费用或业务审批效果。评测之后补充了回调和路径条件方面的指引，保留了改动前的答案和分歧。

### 24 个仓库的资源读写

[冻结判断](resources.review.json)覆盖 JavaScript、TypeScript、Python、Go、Java、C# 的 112 个文件、359 个入口、540 个入口与资源组合。每组分别核对读与写。正例包括可行的间接路径和后续消费。只将两份标注一致的肯定及否定纳入比较。旧版列出静态确认与候选之和，候选仍需核查。AI 列出针对同一给定问题回答存在的数量。

| 口径 | 读正例 / 274 | 写正例 / 221 | 读负例多报 / 243 | 写负例多报 / 270 |
| --- | ---: | ---: | ---: | ---: |
| 0.7 静态确认加候选 | 233 | 180 | 5 | 2 |
| 0.7 另含返回值后续消费 | 241 | 186 | 5 | 2 |
| 本次 AI 回答 | 263 | 211 | 2 | 0 |

[逐项差异](resources.score.json)保留 11 次漏读、10 次漏写、2 次多报。主要难点包括注册后可自删的监听器、调度循环下一轮、动态回调及删除返回值的读语义。1,080 个方向里另有读 17 个未知、6 个分歧，写 14 个未知、7 个分歧、28 个初始化，均不作负例。

命中正例中，261 处读和 203 处写至少有一条引文与第一份标注的操作行重合。这是宽松的位置检查，一段引用可能覆盖多种操作，不能据此证明目标与因果链。可直接交给 `verify` 的 [lowdb](lowdb.review.json) 和 [C# 优先队列](priority-queue.review.json) 已包含在上述分母。

### 15 个仓库的分派

[冻结判断](dispatch.review.json)覆盖另 46 个文件。6 个事件库包含 266 个表达式，3 个路由示例包含 23 个注册点，6 个转发库包含 59 个候选路径。未将多个相关路径当作相互独立的样本。

| 指标 | 0.7 确认加候选 | 本次 AI 回答 |
| --- | ---: | ---: |
| 事件库本地调用对准声明 | 64/69 | 69/69 |
| 本地构造对应声明 | 0/6 | 6/6 |
| 识别回调边界 | 14/14 | 14/14 |
| 外部操作或转换多报本地目标 | 0/173 | 0/173 |
| 事件库共享写入 | 54/89 | 89/89 |
| 事件库负例多报 | 3/396 | 3/396 |
| 具名路由处理器 | 23/23 | 23/23 |
| 先执行的包装入口 | 0/3 | 3/3 |
| 正常分派后可能的共享写入 | 3/8 | 8/8 |
| 具名实参绑定路径 | 48/49 | 49/49 |
| 传参负例多报 | 0/10 | 0/10 |

[评分与分歧](dispatch.score.json)中资源以第一份标注的声明范围为准。事件库另有 44 个未知、19 个分歧，路由 2 个未知、36 个一致负例，路由负例均未多报。资源表外的声明单列在 `outside`，`candidateA` 只与第一份参考比。三次事件库多报都在 Go emitter，其中两处忽略了上游已初始化的条件。识别注册或实参可传递，仍不代表相关回调执行过。

### 另外四个仓库与 Saleor

- [四仓库的回答](ai-review.json)涵盖 47 个入口。已知读正例从历史 23/25 到本次 25/25，写正例从 16/18 到 18/18。另有 43 个一致负例、4 个初始化和 4 个未知。本次 94 个方向与两份参考一致，在固定提交中核对了 69 个引文位置。[样本与参考](../gate/README.md)可用于离线比较。
- [Saleor 固定版本](https://github.com/saleor/saleor/tree/b53cd6818e1bfa31037f27285a248bd89aa1dd06)中选取 1,145 个 Python 文件，7,281,277 字节。12 次 `context` 读回[原 223 个位置](../../test/saleor/may-write-sites.json)，去掉空白后全部包含清单表达式。这里只验证取证能力。另有一份[库存不足时是否写回的三层报告](../../test/saleor/decrease.review.json)，可用随仓库提供的三个文件独立回放。

## 怎样复测

在当前源码仓库根目录运行。只用新版时可以离线执行以下命令。`eval:check` 不传 `--root` 时只对照本地清单、文件摘要、答案和双份标注，所以 `checkedCitations` 为 0。

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
npm run verify:all
npm run test:coverage
node src/cli.mjs verify --root test/saleor --input - < test/saleor/decrease.review.json
```

以下步骤需要本仓的完整 Git 历史。已按[迁移说明](../../HANDOFF.md)建立旧版目录时可跳过第一行。对比耗时和输出 token 才需要安装旧版依赖。`--baseline` 基准会运行所选目录的 CLI，请使用可信提交。

```sh
git worktree add --detach ../Invaria-0.7 2c430d88ac551133351e3e3a5d8aab63e73bf16a
npm ci --prefix ../Invaria-0.7 --ignore-scripts --no-audit --no-fund
node scripts/benchmark.mjs --baseline ../Invaria-0.7 --samples 16
```

资源与分派评测只读取旧提交的清单和标注数据。旧版覆盖数源于[归档预测和元数据](https://github.com/Hubujiu/Invaria/tree/2c430d88ac551133351e3e3a5d8aab63e73bf16a/docs/gate/evidence/generalization/architecture-v1)，按[原评分器](https://github.com/Hubujiu/Invaria/blob/2c430d88ac551133351e3e3a5d8aab63e73bf16a/compiler/test/generalization/score.mjs)对 `main`、`unseen`、`third`、`fourth` 的 `confirmed` 和 `candidate` 求和。包含消费的两项分别是 `readWithConsumption` 和 `writeWithConsumption`。

```sh
npm run eval:resources -- --baseline ../Invaria-0.7
npm run eval:dispatch -- --baseline ../Invaria-0.7
```

要核对全部引文，需要相应的 Git 对象。下面可选步骤从 GitHub 获取 43 个公开仓库的固定提交，只在新建的临时目录中存放 Git 数据。已有按仓库短名存放的 Git 仓库时，将 `SOURCES` 指向它们的父目录并跳过下载。脚本不安装或执行样本项目。

```sh
export SOURCES="$(mktemp -d)"
node --input-type=module <<'JS'
import {manifestReader,fetchMissing} from '../Invaria-0.7/compiler/test/generalization/sources.mjs'
const suite = '../Invaria-0.7/compiler/test/generalization'
const sample = manifestReader(suite)
const projects = ['','route-','delegate-'].flatMap(p=>sample(p+'projects.json'))
for (const batch of ['resources','unseen','third','fourth']) {
  projects.push(...manifestReader(suite+'/'+batch)('projects.json'))
}
projects.push(...manifestReader('docs/gate/evidence/release-holdout')('projects.json'))
fetchMissing(projects,process.env.SOURCES)
JS
```

按每个固定提交读取选定文件，校验摘要并回放每组回答。`checked` 是成功复读引文的回答条数。`cmp` 在逐字节相同时无输出。

```sh
npm run eval:check -- --root "$SOURCES"
node scripts/resources.mjs --baseline ../Invaria-0.7 --root "$SOURCES" | cmp - docs/evaluation/resources.score.json
node scripts/dispatch.mjs --baseline ../Invaria-0.7 --root "$SOURCES" | cmp - docs/evaluation/dispatch.score.json
node src/cli.mjs verify --root "$SOURCES/lowdb" --input - < docs/evaluation/lowdb.review.json
node src/cli.mjs verify --root "$SOURCES/High-Speed-Priority-Queue-for-C-Sharp" --input - < docs/evaluation/priority-queue.review.json
```

有包含上述 Saleor 提交的本地仓库时，可另外运行 `npm run eval:saleor -- --root /path/to/saleor`。这个步骤取回完整仓库中的证据，日常测试只用已随附的源码切片。
