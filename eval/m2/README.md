# 复现 M2 的条件语义试点

[测评结论](../../docs/evaluation/m2.md) · [问题与硬条件](frozen/README.md) · [M0 及历史语料](../run/README.md) · [性能试验合同](performance.md)

`c77cfb63c9d0770baaea081c18551580fe0faef9` 在改动运行代码前封存问题、两份独立标注、硬条件和计分器。`8689e3d0aa784d7875143da0e2ecf2dcf55fc99b` 是独立 Agent 使用的功能候选。`records.json` 是该次盲审、复用和判卷后的计分输入。它可复算 21 题指标。验证来源、签署历史、成本和完整版本变化需使用评测包中的原始记录。

```bash
git diff --exit-code c77cfb63c9d0770baaea081c18551580fe0faef9 -- eval/m2/frozen
(cd eval/m2/frozen && sha256sum --check --quiet SHA256SUMS)
python3 eval/m2/frozen/score.py --controls
python3 eval/m2/frozen/score.py eval/m2/records.json
node --test test/m2.test.mjs
```

## 在本地复核已交付结果

检出评测包 `quality/remote-check.txt` 中 `evaluation/m2-scope` 对应的提交。指定受信的解压目录即可一次完成复核。脚本对照 Git 检出和包内的评测源码及原始清单摘要，然后在临时副本中执行。首次试验、追加试验和更正后答卷独立验收。默认还会在副本上运行 22 项负对照，原始记录保持不变。

```bash
python3 eval/m2/verify_bundle.py /path/to/m2
```

要单独检查各项时，从包含评测器的工具源码根运行。`REPORT` 指向已解压的本次评测目录。标准库足以计分和验证签署记录。重新分词需要 M0 的 `MAIN` 对照检出及其锁定依赖。原始记录含公开项目的局部引文。请先核对来源。

```bash
(cd "$REPORT" && sha256sum --check --quiet SHA256SUMS)
python3 eval/m2/check_evidence.py "$REPORT"
node eval/m2/traffic.mjs "$REPORT" --verify-only --supplement
REPORT="$REPORT" python3 eval/m2/withdrawal.py
node eval/m2/payloads.mjs "$REPORT/optimization/payloads" --verify-only
python3 eval/m2/score_run.py "$REPORT" | cmp - "$REPORT/results.json"
python3 eval/m2/regression.py "$REPORT" | cmp - "$REPORT/regression.json"
# 已安装 gpt-tokenizer 3.4.0 时可重新统计
node eval/m2/traffic.mjs "$REPORT" | cmp - "$REPORT/traffic.json"
node eval/m2/payloads.mjs "$REPORT/optimization/payloads" | cmp - "$REPORT/optimization/payload-summary.json"
```

`check_evidence.py` 不访问仓库或模型。它用 `inputs` 内冻结文件的原始字节，重建题面、逐条引用、时间和独立角色记录。验签后依次核对提案字段、审批与弃权、当前事实、每次返回的原始摘要、全量和增量两路重放。原文以 `.txt` 后缀保存，带有各个上游版本的许可证。`--verify-only` 不重新分词。

## 重做一次独立实验

按 [M0/M1 复测说明](../run/README.md) 准备固定 Git 对象、版本、评测依赖、`SAMPLES`、`SALEOR`、`MAIN`、`CORE`、`WT` 与 `HISTORIES`。设置三个新目录。`RUN` 保存私有试验数据，`TMPDIR` 用于重建，`REPORT` 保存可交付结果。权限按 `umask 077` 创建。不能共享 `RUN`，其中有临时签署身份、完整索引和本地路径。`CANDIDATE` 使用受信归档安装的绝对 CLI 路径。下面的调度脚本只由测评员在有写权限的隔离环境运行。

```bash
umask 077
mkdir -p "$RUN" "$REPORT" "$TMPDIR"
export PYTHONDONTWRITEBYTECODE=1
python3 eval/m2/lab.py build
```

- `build` 逐组核对 Git 文件摘要，索引完整提交。每组单独的受信策略，题目相同，角色各用一个新会话及独立试验身份。lowdb 和库存组故意把直接写请求放到另一所有者的域内以测试反例。这些规则仅用于受控实验，与上游项目实际治理政策无关。
- `lab.py start CASE PHASE` 开启一个限时阶段。只将输出的 `python3 …/tool.py` 调用方式和下述任务交给指定会话。不要提供参考答案、仓库文件访问、其他会话记录或额外脚本。调度脚本记录可见 CLI 原文，限制可调用接口。系统账户权限仍由操作员隔离，脚本本身不提供操作系统沙箱。
- 参与者先用 `--assignment` 获取当轮问题，最后向 `--finish` 的标准输入写一份 JSON，键为当前全部短问题 ID，值为各题可公开的中文结论，包含主体、目标、操作位置、条件和未知。不收集模型内部信息。上述两个管理动作不计 CLI 次数，派发到封存计时，分阶段相加。预算见 [gates.json](frozen/gates.json)。失败和补查一并记录。

| 阶段 | 会话 | 任务 |
|---|---|---|
| `blind` | 独立复核者 | 从隔离的原始视图查证，先封存全部答案。只提供 `task show`、`inspect`、`context`、`find`、`read`、`guide` 等用法 |
| `leaf` | 独立分析者 | 在主视图每个非摘要问题提交一条精确见证，或给出有依据的弃权。使用 `claim propose` 或 `task abstain` |
| `review` | 原复核者 | 两人封存后才查看提案。按原文与独立判断逐项批准、退回或拒绝，弃权只评述 |
| `summary` | 原分析者 | 仅 lowdb 和 stock，使用已审同场景调用与终点效应，按序提交组合条件及边界 |
| `confirm` | 原复核者 | 仅上述两组，逐跳检查条件兼容性、未知和摘要，独立决定 |
| `read` | 全新只读会话 | 从正式事实、图和弃权记录回答，不访问源码。引用完整生效 ID、源位置与未知，摘要也需列出每跳 ID |

`blind` 开启后即可开启 `leaf`。`review` 必须等两者都封存。每次开启后要求角色交卷，再开启下一步。阶段不会自动调用模型。例以下列命令分别开启 Flask 的三个角色。

```bash
python3 eval/m2/lab.py start flask blind
python3 eval/m2/lab.py start flask leaf
# 等两份答卷均已封存
python3 eval/m2/lab.py start flask review
# 已封存复核结论
python3 eval/m2/lab.py snapshot flask flask-final
python3 eval/m2/lab.py start flask read
```

对 `tsyringe`、`lowdb`、`stock`、`jsonA`、`jsonB` 同样操作。两组有摘要的在 `review` 后先用 `snapshot CASE CASE-leaves` 保存叶子，再运行 `summary` 和 `confirm`，最后 `snapshot CASE CASE-final` 后开启读者。`snapshot` 命令也会检查规则和投影，与参与者调用分列。

## 连续变更与独立复核

三个 Saleor 组使用同一条 `A → B → C → C → B → A → B` 序列。每一步单独执行 `python3 eval/m2/lab.py step CASE INDEX`。首次建库为 0，`jsonB` 在 `build` 时已前进到 1。等对应角色交卷再变动视图。

- `jsonA` 在 A 取证后依次执行第 1–6 步。
- `stock` 在 A 取证后执行第 1 步。在 B 为 `stockAgain` 开启两个新会话完成 `blind`、`leaf` 与 `review`，随后 `snapshot stockAgain stockAgain-final`。继续对 `stock` 执行第 2–6 步。
- `jsonB` 在 B 取证后执行第 2–6 步。最后用 `jsonAgain` 两个新会话重新做一次三阶段审批和 `snapshot jsonAgain jsonAgain-final`。两次补做均不增减原题分母。

```bash
python3 eval/m2/audit.py
python3 eval/m2/replay.py
```

`audit.py` 直接按 Git 原始字节复查全部证据的 UTF-16 坐标、UTF-8 字节范围和哈希，核对读者的视图、引用与时限。`traffic.mjs` 按 CLI 原始字段顺序验证公钥和签名。`replay.py` 在两个新库重做每步操作，同一份受信历史下分别增量和全量解析，比较表、知识、规则、图、退出码与空操作。仅可重放本轮操作员信任的本地记录，不给未核验的档案提供签署权限。

将 `judging/panel.json`、`source.txt`、`renewals.json` 交给两名无上下文的新评测者。逐项对照两份冻结标注的核心要求和原始代码。作者公开回答与实际持久记录需要共同正确，读者单独判定。主体、目标、关键操作、条件、未知、注册和实际执行、请求和提交的实质错误必须扣除。补做库存问题涉及的源文件已复核与 A 字节相同。引用 ID、操作行、证据和版本由程序另判。

每位评测者分别提交 `judging/one.json`、`judging/two.json`，每题为 `{"answer":true,"reader":true,"reason":"公开判定依据"}`，另在 `judging/renewal/` 提交同名补做结果，省略 reader。若单项有分歧，追加独立的 `three.json`，按单项多数决定。保留所有原始投票。

```bash
python3 eval/m2/score_run.py "$REPORT" > "$REPORT/results.json"
```

## 原基准回归与性能

保留 M0 的 `m0` 目录，把 M1 的 `summary.json`、`raw/navigation.json` 放入 `baselines`。原 `eval/run` 脚本不改评分规则，使用 `regression` 代替 `raw` 保存 `r1`、`r4`、`navigation.json`、`governance`、`transactions.json`、`legacy-edits.json` 和 `r3`。`history-baselines` 复用冻结版本同一历史。脚本旧列名 E、M1 和 m1Exact 在新运行表示 `CANDIDATE` 的结果。`quality/coverage.log`、`quality/min-node.log` 为两种 Node 测试输出。`regression.py --no-perf` 可在独立资源测试前验证逻辑回归。

```bash
python3 eval/m2/regression.py "$REPORT" > "$REPORT/regression.json"
```

单独的[条件读取试验](performance.md)以 `CANDIDATE` 为功能基线，在原始隔离目录中使用 `python3 eval/m2/perf.py OUTPUT NEW_CLI`。仅重算时改用 `python3 eval/m2/perf.py OUTPUT --score`。评测包不含密钥、数据库或调度席位的私有配置。

### 优化后的独立复测

原始题面、答卷和签署来自 `8689e3d`。读优化的运行提交为 `91622e1846824a808a23585a53ec2fdd4c69a6b2`。先归档前者的 `regression`、`quality` 和不含 R3 的回归汇总至 `foundation`。后者从新的 Git 归档和锁定安装重新做完整回归。两个候选的文件指纹各自在其 `quality/runtime.sha256`。以下命令仅供握有本轮本地试验输入的评测员使用。各次测量均单独串行运行，避免其他密集作业。

```bash
# OLDCLI 为原始参与者使用的程序，NEWCLI 为待测程序
CANDIDATE="$OLDCLI" python3 eval/m2/perf.py "$REPORT/optimization/read-1" "$NEWCLI"
export CANDIDATE="$NEWCLI"
python3 eval/m2/replay.py --compare "$REPORT/optimization/replay"
python3 eval/m2/payloads.py "$REPORT/optimization/payloads"
node eval/m2/payloads.mjs "$REPORT/optimization/payloads" > "$REPORT/optimization/payload-summary.json"
# 追加的单组复核预先固定在 b15feab，需先保存简表
CANDIDATE="$OLDCLI" python3 eval/m2/stratum.py "$REPORT/optimization/tsyringe" "$NEWCLI"
python3 eval/m2/check_evidence.py "$REPORT" --capture
python3 eval/m2/withdrawal.py --simulate
# 在独占的时间窗测历史 R3，再校验其余回归
python3 eval/run/saleor.py "$REPORT/regression/r3"
python3 eval/m2/regression.py "$REPORT" > "$REPORT/regression.json"
```

- `replay.py --compare` 在空库里重建原始事件，先确认与会话记录逐项一致，再把摘要单独保存。它不会改动原始会话、试题和分母。
- `payloads.py` 从完整签署历史取得相同视图上的全表和简表。只比较已审事实的输出。分词前必须确认所有字段与原始视图一致，尤其是条件、未知、坐标和上游依据。
- `withdrawal.py --simulate` 在两个全新的本地副本中还原 lowdb 和 Saleor 库存记录。对每个已审项分别模拟撤销和争议，每次再从原始视图独立开始。检查旧视图拒绝、直接反例、路径、关联撤回、无关事实和强制重建。16 次模拟操作全部标为 `SIMULATION`，仅作机制对照，不计入参与者记录、判卷或时间。无参数时只检查存档。
- `inventory.py` 按 M0 相同文件口径读取本仓库 Git 历史与锁定安装，依赖 `baselines/engineering.json` 和各版本的 `runtime-commit.txt`。交付后在完整 Git 检出中运行 `python3 eval/m2/inventory.py > "$REPORT/engineering/inventory.json"`。对打包安装运行 `eval/run/package.py` 生成 `quality/installed.json`。最后用 `python3 eval/m2/outcome.py "$REPORT"` 生成 37 项观察表及试点判定。`measured` 仅表示表中写明的范围已经测过。

## 单独复测无预设问题的入口

[补测合同](discovery.md)已在 `f225339` 固定。此项使用 `91622e1`。沿用已建好的主试验目录，另起临时签署身份、私有状态与输出目录。`discovery.py` 使用同一角色包装器，去掉策略、状态和语法候选队列读取。分析者新增 `task open` 权限，读者只看已审列表、已审投影和通用指引。只把包装器调用方式、角色、预算及通用命令语法交给相应新会话。

```bash
python3 eval/m2/discovery.py build
python3 eval/m2/discovery.py start blind
python3 eval/m2/discovery.py start leaf
# 在两个独立会话封存后继续。下文每个 start 都须等该角色交卷。
python3 eval/m2/discovery.py snapshot pending
python3 eval/m2/discovery.py start review
python3 eval/m2/discovery.py snapshot leaves
python3 eval/m2/discovery.py start summary
python3 eval/m2/discovery.py snapshot pending-summary
python3 eval/m2/discovery.py start confirm
python3 eval/m2/discovery.py snapshot discovery-final
python3 eval/m2/discovery.py start read
python3 eval/m2/discovery.py capture
python3 eval/m2/discovery.py panel
```

让无上下文的评测者使用 `discovery/panel.json` 和 `inputs` 下该版本的 `Low.ts.txt` 独立判定。将其 `blind`、`facts`、`reader` 三个布尔值与公开理由保存在 `discovery/judgment.json`，再运行 `python3 eval/m2/discovery.py check > "$REPORT/discovery/result.json"`。如果某一步无法完成，保留已有档案并报告失败，不能通过替换问题或补签继续计为成功。

复核已有档案时只执行下列命令。`RUN` 指向空的临时目录。最后一条重分词可选。

```bash
REPORT="$REPORT" python3 eval/m2/discovery.py check | cmp - "$REPORT/discovery/result.json"
node eval/m2/traffic.mjs "$REPORT/discovery" --verify-only
node eval/m2/traffic.mjs "$REPORT/discovery" | cmp - "$REPORT/discovery/traffic.json"
```

### 失败后的两次独立对照

第一个合同是[扣减库存](recovery.md)，第二个是[释放库存占用](qualification/README.md)。保留原有封存记录。`east` 和 `north` 用 `91622e1`，`west` 用 `0a2eea7`，`south` 用 `3aa87dd`。角色运行时由各自首次 `build` 保存的固定路径选择。每组重复上面同一套步骤，在 `discovery.py` 后面插入组名，末次快照名换为 `组名-final`。分析席的第一条 CLI 必须是 `guide EVIDENCE`。盲审封存前只能阅读原始视图。每题两组的面板去掉版本映射后，交给同一名独立评测者对照源码和标注。语义判定、结构匹配、预算分别保存。单项失败不改写其他结果。

`READCLI` 指向 `91622e1`，`CANDIDATE` 指向待测版。`private_field.py --collect` 在全新副本上验证实际失败的私有字段登记，使用新的模拟身份。`0a2eea7` 保存到 `discovery`，再次用 `3aa87dd` 时追加 `--qualified` 保存到 `qualification`。`guidance.py --collect` 只在最初的隔离评测环境中重放原签署动作，对照真实失败任务看到的 `task show`，验证审批与规则未改变。旧程序和新程序都从空库开始。这些复验不启动模型，不能计为又一次 Agent 答题。

已封存的交付包可用以下命令复核，无需私钥或网络。正式结果还会分别重算三个受测程序的逻辑及资源统计。`optimization/verified`、`scope`、根目录的 `quality` 和 `regression` 分别对应读优化版、第一次修正版和最后一次受测版，`foundation` 留存读优化前的功能基线。

```bash
for arm in east west north south; do
  python3 eval/m2/discovery.py "$arm" check | cmp - "$REPORT/$arm/result.json"
done
python3 eval/m2/guidance.py
python3 eval/m2/private_field.py --qualified
node eval/m2/traffic.mjs "$REPORT" --verify-only --supplement --private-field --qualified-field
python3 eval/m2/continuity.py "$REPORT" | cmp - "$REPORT/qualification/continuity.json"
```

### 已采纳事实的版本回退复验

释放占用题的两份独立签署记录各增加一份隔离副本。该诊断在原评测合同之外，不更改得分或角色预算。用仓库的同一条 A → B → C → C → B → A → B 历史，先逐步同步，再分别从空库重建增量与强制全量轨迹。只使用 A 轮真实签署，不加新提案。两条轨迹的每个状态都应相同。预期 A 的正式结论在 B 的全局配置变化后过期，规则与组合路径应回到 UNKNOWN。即使内容回到 A，先前审批也不得自动复活。单纯文档和空同步不应新增失效。另行计量配置变动带来的保守重验，与源文件改变分开。

## 更正演练

[更正标准](repair.md)在 `5a92403` 固定。只在原始两组都已计分且有可复制的本地状态时使用。新目录 `RUN/agent/repair` 保留单独的工作副本。原分析、复核会话继续使用各自的试验身份和程序，另请两个无上下文的新会话读取各自的有效视图。

```bash
# 分别使用 north 和 south。按下列顺序逐条运行，每一阶段必须等相应独立会话提交。
python3 eval/m2/repair.py north build
python3 eval/m2/repair.py north withdraw
python3 eval/m2/repair.py north leaf
python3 eval/m2/repair.py north review
python3 eval/m2/repair.py north summary
python3 eval/m2/repair.py north confirm
python3 eval/m2/repair.py north read
python3 eval/m2/repair.py north capture
```

每个 `tool.py` 只交给对应参与者。复核者先核实遗漏，按实际情况签署撤销。待重提的任务只来自已撤销的原子关系和失效的组合。原子复核与组合复核分别进行。读取阶段不显示反馈、已过期或被撤销的历史。`capture` 使用独立的数据库副本重放签署，更正后再做一次全量同步。一个新的独立评测者只看两份匿名面板、双标注与公开原文，分别给出 `facts`、`reader` 布尔值和 `reason`。将结果按实际映射写入 `repair/组名-judgment.json`。

```bash
# 有冻结分词依赖时采集可见用量
node eval/m2/traffic.mjs "$REPORT/repair" --repair > "$REPORT/repair/traffic.json"
python3 eval/m2/repair.py check > "$REPORT/repair/result.json"
# 回退复验另用未更正的原副本
python3 eval/m2/rollback.py --collect north
python3 eval/m2/rollback.py --collect south
```

无私钥复核只用 `python3 eval/m2/repair.py check` 和 `python3 eval/m2/rollback.py`。已知反馈后的修正不能代表首次发现能力。
