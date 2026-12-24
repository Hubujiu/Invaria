# M0 与 M1 复测

[M1 实测](../../docs/evaluation/m1.md) · [冻结合同](../m1/README.md) · [M1 默认行为](../../docs/usage.md) · [用户迁移](../../HANDOFF.md)

M0 于运行代码之前提交，提交号 `6451554cd68e17b006723a7bd2911c4b9ef7cc75`。冻结了三版对照、输入、声明口径、任务次序、评分规则和范围外项目。这里是收集真实观测、保存失败和重新计分的脚本。验收运行在隔离的工具检出上，目标仓库只读 Git 对象，所有注入和重放都在临时副本。脚本仅用于开发验收，分发的 CLI 不导入 Python、模型或评分器。

## 对照与数据

| 代号 | 对应版本 | 计分限制 |
|---|---|---|
| A | `2c430d88ac551133351e3e3a5d8aab63e73bf16a`，原 main | 旧自动治理按原合同评估。记录内部真值和退出码 |
| B | `5ff41c9cdf404496374365d967ac8697caadfcfd`，Core | 只读取证。没有同功能建库、签署事实和门禁 |
| C | `3d754750f26f0798d4bfdc6adda40a7e6d7443c2`，Phase 1 | 默认读取与显式索引分开。问答和 R3 选择显式索引 |
| E | M1 的独立 Git 归档与锁文件 | 初版、回归修订和清点优化分开存档。用发布包中 `m1/runtime-commit.txt` 固定正式版本 |

1. 使用包含三个历史提交的源码仓库。依次将 `MAIN`、`CORE`、`WT` 设为三个准确、完整的旧检出目录。使用原版锁文件安装工具依赖。main 的历史分析插件、TypeScript 5.9.3 与 gpt-tokenizer 3.4.0 使用该版依赖。Phase 1 的语法依赖在 `$WT/src/index` 下单独安装。不要在被分析的项目中运行安装命令。
2. 依据 [roots.json](../m1/frozen/roots.json) 准备本地 Git 对象。`SAMPLES` 下按短名放 43 个样本，`SALEOR` 指向对应仓库。`HISTORIES` 下按短名放 10 个有足够历史的业务仓库，Saleor 和 Invaria 使用上面两个已有对象库。R4 每仓需保留固定终点及 20 个第一父提交。
3. 使用 Linux、Node.js 24.22.3、Git、CPython 3.12.14 和评测侧 psutil 7.2.2。最低 Node 24.8.0 另测。`RUN` 为新的私有临时目录，`REPORT` 为新的结果目录。`REPORT/m0` 取自交付评测包，包含冻结的历史资料和独立声明参考。状态或临时密钥不进入评测包。
4. 每个候选都使用空的结果目录。R1 和 R4 允许在同一内容的候选上从落盘完成的单仓结果续跑。不要在更换运行程序后复用这些文件。对比性能时单独串行运行 `saleor.py`，避免并发重型任务。冷建指空数据库，系统文件缓存不清空。

## 冻结校验与采集

以下在源码根目录执行，先导出上节环境变量。`PIN` 是待测运行提交。若复测已交付版本，先校验 `m1/runtime.sha256` 与对应提交完全一致。脚本与用户文档可能在运行提交之后新增，请从交付源代码调用评测器。

```bash
umask 077
export PYTHONDONTWRITEBYTECODE=1
mkdir -p "$RUN/frozen" "$RUN/temp" "$RUN/agent" "$REPORT/raw" "$REPORT/m1"
export TMPDIR="$RUN/temp"
git diff --exit-code 6451554cd68e17b006723a7bd2911c4b9ef7cc75 -- eval/m1
(cd eval/m1 && sha256sum --check --quiet SHA256SUMS)
python3 eval/m1/freeze.py
python3 eval/m1/score.py --controls
python3 eval/m1/oracle.py "$RUN/check.jsonl.gz" | cmp - eval/m1/frozen/reference.json
(cd "$REPORT/m0" && node archive/eval/score-resources.mjs --controls | cmp - archive/results/resource-controls.json)

git archive "$PIN" | tar -x -C "$RUN/frozen"
(cd "$RUN/frozen" && npm ci --ignore-scripts --no-fund --no-audit)
export CANDIDATE="$RUN/frozen/src/cli.mjs"
python3 eval/run/baselines.py "$REPORT/m0/baselines/work"
python3 eval/run/saleor.py "$REPORT/raw/r3"
python3 eval/run/r1.py "$REPORT/raw/r1" "$RUN/check.jsonl.gz"
python3 eval/run/history.py "$REPORT/raw/r4"
python3 eval/run/history_baselines.py "$REPORT/raw/history-baselines"
python3 eval/run/governance.py "$REPORT/raw/governance"
python3 eval/run/navigation.py "$REPORT/raw/navigation.json"
```

- **R0** 的 1,087 条文件去向、215 项验收、17 种语言和 37 项指标不随候选变化。原门禁测试的普通结果和严格预算分开保留。Core 与 Phase 1 运行各自原测试。旧版测不到的功能保持缺失。
- **R1** 每个提交分别用 Git 与同版工作树建库。验证条目、模式、字节和去向，比较结构表及空操作。声明参考由独立的 TypeScript 与 CPython 前端生成。校验 AST 坐标与字节、被解析源码原始哈希、所有导入请求片段摘要。名称多重集包含父链和精确范围。单独统计全部结构记录与可比较的编译器子集。起止坐标通过不代表语义正确。
- **R2** 历史读写和分派问题留作后续完整语义评估。这里仅对公开题 `pilot-03` 和两项受保护写入进行真实角色试点。`navigation.py` 额外用同一批 9 仓、58 个文件、113 个名称和 138 个位置进行导航回归，仅读取，不评定业务逻辑。
- **R3** 还原原先 1,145 个 Saleor 文件，每个操作都启动新进程。30 对空库、100 对无修改、100 对替换同一真实调用的参数、30 对相同修改强制重建，每对交换先后。C 明确指定 `saleor`，E 默认全仓，输入都只含原面板。独立比对 223 个锚点和 168 个所属符号，四段及二十段批量读取逐字检查。父进程按最近秩计算中位数、P95 和最大值。使用 Node 高水位及约 20 ms 间隔的进程树 RSS 和目录尺寸采样，瞬时峰值可能未捕捉。单独给出稳定逻辑字节数。`edit_pair.py` 对比两种 M1 清点实现在同一增量任务上的结果一致性，仅作优化诊断。
- **R4** 每次用独立 Git 清单复核树和变化集合。两个库从相同的事件历史推进，强制重建库重新解析语法，增量库只处理变化。比较表、版本、规则结果、队列、图和文档，额外验证重复同步。真实业务语义失效另在有独立审核的 lowdb 上验证，不能把 252 个结构状态算作 252 个语义正例。
- **R4 范围对照** 在相同 252 个提交上补跑旧版。main 在固定路径重建工作树并沿用其自身数据库，Core 和 Phase 1 用相同的 Git 对象。Phase 1 额外跑默认与显式全树索引，均保留缓存。以每个版本能交付的清单行数为准，单列命令错误与空结果。没有证据表明旧版支持相同的知识事件时，不计算同代授权成功率，也不把旧版清单时间等同于 M1 的治理时间。
- **固定治理场景** 每组 30 个新进程，交错状态库、命令参数次序和 CI 标记。只保存一份完整的规范化结果及所有进程的输出哈希。结果必须和每份哈希一致。另由直接读取 SQLite 的评分侧代码独立还原边，核对原文、图和表格。负例测试确认错误码和写入前后状态一致。`governance.py` 的模拟写入只验证机制，不计为 Agent 结论。


## 真实 Agent 席位

本评测器没有模型运行时。`participants.py` 只准备工作副本、CLI 地址和隔离状态。每份任务由独立外部会话完成，评测员管理会话、启动记录与输出路径。独立分析、先盲审再揭示、仅复用三个角色不能共用对话历史。受测者不查看参考答案、其他组的记录、系统路径或模型内部信息，不执行被测源码。日志包含可见命令和来源文本，请使用允许记录的公开样本。

```bash
python3 eval/run/participants.py qa
python3 eval/run/participants.py case lowdb
python3 eval/run/participants.py case market
```

- 按 [预注册顺序](../m1/frozen/gates.json) 启动 `p01` 至 `p12`。每个席位派发前执行 `python3 eval/run/participants.py start NAME`，只将 `python3 "$RUN/agent/NAME/tool.py" <CLI 参数>`、可用语法、相同问题和预算交给新会话。定稿时以同一脚本 `--finish` 从标准输入接收公开答案，单独记时，不消耗被测 CLI 调用次数。首轮以评测员记录的派发与收到回复时间为近似值，答复去除格式后归档。两轮都有逐条 CLI 原文、耗时与退出码。
- 题目为“调用异步 Low.update 后，是否一定执行适配器写入，并且一定落盘？给出可以确认的最强结论。附成立条件、逐跳文件行号、仍未知的范围及可复用的事实和依赖。”各组 3 次，14 次 CLI 调用、600 秒上限。A 允许 find/read/search，B 允许 files/read/search/context，C 与 E 允许 find/read/search/context/anchors，分别用 slice 和 inspect。默认目录语义不同，目标实现都能访问。建库不混入问答时间。
- 问答结束后，用 `python3 eval/run/review.py` 生成随机掩码题包 `masked.txt`。两位隔离的复核者先独立阅读该文件，分别按三条冻结最低要求和引用有效性给 0/1。补充引用通过同版 `supplement.txt` 二次核实。记录到 `grades.json`，若存在分歧，再由未见先前判决的第三个会话独立评阅全部答复，按单项多数裁定分歧。保留判卷理由和原始失败，不根据投票更改答案或版本。
- 对 `CASE=lowdb` 和 `CASE=market` 分别先启动 `CASE-reviewer` 的独立检查，再让 `CASE-author` 提交一项有条件的直接写请求。复核者看不到提案，先封存自己的结果。提交后执行 `python3 eval/run/participants.py next "$CASE" reviewer` 并再次 `start` 该复核者。仅当判断与证据一致时独立批准。经批准后用 `next "$CASE" reader` 固定新视图，`start` 全新只读会话。只准读取状态、覆盖、事实、图和导出，不准复读源码。若没有有效批准，则报告未完成并保留失败记录。
- `python3 eval/run/live.py "$REPORT/raw/live"` 复制真实签署记录重放变更，原始审阅视图保留。`lowdb-revisit` 用新会话复核变动范围。补充的重新授权实验在独立副本用 `python3 eval/run/renewal.py begin` 建立 `renewal-reviewer` 和 `renewal-author` 席位。复核者先封存独立结论。补交后用 `renewal.py proposal "$REPORT/raw/live"` 解锁提案，复核后用 `renewal.py review "$REPORT/raw/live"` 核对新旧事实。
- `python3 eval/run/spot.py "$RUN/check.jsonl.gz"` 生成 18 个声明抽查文件，独立记录两份标注 `spot_first.txt` 与 `spot_second.txt`。按哈希固定选择短文件，分语言含无声明对照。该补充抽样只提供额外交叉检查。M1 没有两位独立自然人标注者，不能据此声称完成双人抽检。

```bash
python3 eval/run/agents.py "$REPORT/raw/agents" --collect
python3 eval/run/common_queries.py "$REPORT/raw"
```

`--collect` 只复制允许公开的证据文件，不复制用户状态、角色设置或私钥。已有结果时去掉 `--collect` 可重新验签及计量。工具文本按 o200k_base 对 stdout、stderr、JSON 参数与 stdin 分开编码，不能代替模型输入、输出、缓存、计费或人时。`--finish` 是评测记录动作，真实 CLI 的错误返回计入预算。角色隔离限于同一台机器、同一模型服务上的新会话与本地签署身份。没有跨模型或真人独立性保证。单题重复不能用于宣称成本或语义质量优胜。


另用 `common_queries.py` 诊断 C 与 E 的输出差异。对两组公开命令原样交叉回放，仅允许 find、read、context 与 search 的只读参数。要求原组响应与记录逐字相符。按命令对应的坐标、引用、文本或匹配项和分页核对，另列接口不同、范围或位置不同、任一侧报错的请求。只对交付内容一致的子集统计完整返回量。该项是在首轮结果后增加的描述性分析，不决定语义或成本是否通过。

## 补充回归与交付验证

从旧版固定的 11 个随机种子中各抽取 200 组动作。`scripts/index/incremental.mjs` 使用兼容接口，另跑每种子 10 组混合编辑。`transactions.mjs` 使用 M1 默认接口，比较两份相同事件历史的数据库，含提案、签名、撤权、拒绝、撤销、键变化和运行时错误。对文件、符号、边、变更、事实、依赖、事件和头表的写入分别注入事务失败。每种子另让一个独立进程在发布后、提交前退出。逐次检查旧状态和外键完整性。动作分布和触发的失败步数要与历史一致，动作所承载的业务行为按版本分别解释。

在工作树与待交付运行提交的运行源文件相同时执行。性能测试与这些压力测试在不同时间段运行。`package.py` 只执行可信工具包内的三组使用示例，不加载目标项目脚本。

```bash
node scripts/index/incremental.mjs --main "$MAIN" > "$REPORT/raw/legacy-edits.json"
node eval/run/transactions.mjs "$REPORT/m0/archive/properties-final.json" > "$REPORT/raw/transactions.json"
XDG_STATE_HOME="$RUN/temp/verify" npm run verify:all > "$REPORT/m1/verify.log" 2>&1
XDG_STATE_HOME="$RUN/temp/coverage" npm run test:coverage > "$REPORT/m1/coverage.log" 2>&1
# NODE_MIN_BIN 指向 Node 24.8.0 可执行文件所在目录
PATH="$NODE_MIN_BIN:$PATH" node -v > "$REPORT/m1/minimum.log"
XDG_STATE_HOME="$RUN/temp/minimal" PATH="$NODE_MIN_BIN:$PATH" npm test >> "$REPORT/m1/minimum.log" 2>&1
npm pack --json --pack-destination "$REPORT/m1" > "$REPORT/m1/pack.json"
npm install --ignore-scripts --no-audit --no-fund --prefix "$RUN/pkg" "$REPORT"/m1/invaria-*.tgz
python3 eval/run/package.py "$RUN/pkg/node_modules/invaria" "$REPORT/m1"
python3 eval/run/engineering.py "$REPORT"
python3 eval/run/paired.py "$REPORT"
python3 eval/run/summarize.py "$REPORT"
python3 eval/run/outcome.py "$REPORT"
```

`paired.py` 的配对单位是仓库。按种子 1795 有放回地抽取 20,000 组，每个仓库的所有目标在同一次重采样中共同出现。按仓平均与按条目合并分别报告候选减对照的百分点差以及 95% 百分位区间。清点失败记为该仓没有交付可用清单。语义和耗时的缺测不折算为零。导航按文件和起始行计命中，歧义目标一并保留。固定历史题只给描述性区间，不对全新盲测作显著性或优胜判断。

`outcome.py` 按冻结的 37 行指标附加当前试点数据和范围说明。它只在前面的独立重放和测试通过后使用。双人标注和计费均未取得，相关结论保持未决。

## 补做自然人抽检

`labels.py` 可用评测包里的抽样原文生成独立离线表单。两位评阅者分别拿到同一份空白 HTML，提交前不接触参考或彼此的记录。每人独立导出一份 JSON。评测组织者负责核对人员、独立性和争议项，脚本只能比对格式和结果。不要把测试用的合成输入或模型输出当作人工评阅。

```bash
python3 eval/run/labels.py "$REPORT/raw/agents" "$REPORT/I03-review.html"
python3 eval/run/labels.py "$REPORT/raw/agents" first.json second.json
```

复算已交付结果时，无需重新派发会话。将 `REPORT` 指向解包目录，`MAIN` 指向含原版锁定分词器的可信检出。保留 `RUN` 指向空的临时目录，运行以下命令。计分脚本使用 Python 的断言，请勿启用 `-O`。

```bash
(cd "$REPORT" && sha256sum --check --quiet SHA256SUMS)
python3 eval/run/agents.py "$REPORT/raw/agents"
python3 eval/run/paired.py "$REPORT"
python3 eval/run/summarize.py "$REPORT"
python3 eval/run/outcome.py "$REPORT"
(cd "$REPORT" && sha256sum --check --quiet SHA256SUMS)
```
