# M3 评测复核

[结论与限制](../../docs/evaluation/m3.md) · [预注册范围](PLAN.md) · [结果 JSON](results.json) · [测评包摘要](artifacts.sha256) · [签审记录摘要](handoff.json)

下面分开处理三件事。核对给定成绩不需要模型或私钥。复建行为需要对应 Git 版本和工具。重新盲测需要新的独立会话与题目。

## 核对公开材料

在包含本评测器的可信工具仓库操作。需要 Python 3.12 和 Node 24.8+。保持 Python 断言开启。将交付的 `m3.zip` 和 `invaria-0.11.0-m3.0.tgz` 放入同一目录，先对照独立固定的[文件摘要](artifacts.sha256)。

```bash
umask 077
tools=$PWD
artifacts=/path/to/artifacts
(cd "$artifacts" && sha256sum --check "$tools/eval/m3/artifacts.sha256")
lab=$(mktemp -d)
python3 -m zipfile -e "$artifacts/m3.zip" "$lab"
report="$lab/m3"
python3 eval/m3/archive.py "$report" --package "$artifacts/invaria-0.11.0-m3.0.tgz"
```

- `archive.py` 比较工具仓库内封存的题目、签审摘要和成绩。它检查材料清单、重算结果、验证跨文件签名与引文，并核对 npm 包的每个文件。没有安装包时可省略 `--package`。无需安装 Invaria。只运行 `python3 eval/m3/replay.py "$report" --controls` 可以仅用 Python 标准库复算归档中的数字和 17 个反例，不执行签名复核。
- `transfer.py verify` 调用 [Node 验证器](../field/validate.mjs) 复验空策略、先行盲答、可见命令、角色签名、审批预览、引用字节及撤权。再从已发布知识和答复重建匿名卷，对比评语并按交集计分。原始材料为 `transfer/`。若需要重新分词，将 `MAIN` 指向已安装 `gpt-tokenizer@3.4.0` 的项目并给 `archive.py` 加 `--tokens`。按 CLI 参数 JSON、标准输出、标准错误分别分词。任务文本与答卷另列。未观测实际模型费用。各阶段从发题到封卷的时间含调度且可能并行。
- `m2.json` 是前一轮的已封存结果。原四仓的 CLI 原文、独立标注、签署动作和编辑对照在 `knowledge.zip`，按照 [M2 复核手册](../field/README.md) 另行核对。
- 自带哈希可以检查损坏。若材料、摘要和脚本来自同一个未核实来源，不能据此建立信任。结论严格限于给定版本与题面。签名和代码位置验证不能排除语义误判，也不证明审批者的组织身份。

## 从零恢复一份真实业务知识

保留上一段的 `lab` 和 `report`。以下步骤使用固定的 Django Redis 提交，在空目录恢复。首个准备步骤访问公开 Git 版本。已有离线对象库时可直接使用 `repos/django-redis`，其中须包含[第一父链](transfer-history.json)。不检出和执行被分析项目。

```bash
npm ci --ignore-scripts --no-audit --no-fund
repos="$lab/repos"
mkdir -p "$repos"
git init -q --bare "$repos/django-redis"
rev=a88fa291680c779db2c703edf7853346c737ca47
git -C "$repos/django-redis" fetch --no-tags --depth=64 \
  https://github.com/jazzband/django-redis.git "$rev"
python3 eval/m3/handoff.py "$report" "$repos" --only django-redis --walk
```

要自己查看这份知识，下面的命令从可信工具仓库取固定摘要，另建可保留的状态。受试者身份只用于历史验证，不能填到真实项目的生产策略。

```bash
dir="$report/journals/django-redis"
invaria_study_pin() { node -p 'require("./eval/m3/handoff.json")["django-redis"][process.argv[1]]' "$1"; }
install -m 600 "$dir/policy.json" "$lab/policy.json"
install -m 600 "$dir/journal.json" "$lab/journal.json"
printf '%s  %s\n' "$(invaria_study_pin policy)" "$lab/policy.json" | sha256sum --check -
invaria_study_cli() {
  node src/cli.mjs "$@" --root "$repos/django-redis" --ref "$rev" --state "$lab/rebuilt"
}
invaria_study_cli restore --policy "$lab/policy.json" --bundle "$lab/journal.json" --digest "$(invaria_study_pin digest)"
invaria_study_cli knowledge --view "$(invaria_study_pin view)"
invaria_study_cli claim list --active --brief --view "$(invaria_study_pin view)"
code=0
invaria_study_cli check || code=$?
test "$code" -eq 3
```

预期有一份业务记录、三份生效事实，检查退出 3。复建的知识回答批量返回空值的含义，未配置规则的策略仍然未知。所有操作都不需要原始分析者和审阅者的私钥。

## 重放五仓与签审状态变化

在 `repos` 下按照 [M2 固定版本](../field/trees.txt) 准备另外四个 Git 对象库，目录名为 `python-diskcache`、`bullmq`、`huey` 和 `django-oscar`。上游地址及版本在 `licenses/projects.json`，用[固定历史](../field/history.json)核对对象是否齐全。`--walk` 另需 `MAIN/node_modules/typescript` 为 5.9.3。默认使用当前源码，可用 `CANDIDATE` 指向已安装的 `…/node_modules/invaria/src/cli.mjs`。操作读签审包并在临时目录重建，原件保持不变。

```bash
python3 eval/m3/handoff.py "$report" "$repos"
python3 eval/m3/handoff.py "$report" "$repos" --walk
python3 eval/m3/entrypoints.py "$repos" "$lab/entrypoints.json"
```

- [handoff.py](handoff.py) 核对 Git、策略与签审包，用新根路径恢复、再次备份。四仓比较业务摘要、架构和模块图、调用与数据流图、Markdown、SARIF。Django Redis 比较读者拿到的正式记录和无策略判定。`--walk` 重算四仓的 110 步和 12 个 PR 结果，另重算 Django Redis 的 27 步。对照版本、适用性和证据，跳过跨目录不可比的本地路径和时间。
- [proofs.py](proofs.py) 直接读取对应 SQLite 结构和生效事实，按文件、字节和 UTF-16 列号核对投影，展开图中的聚合关系。[field_history.py](field_history.py) 以 Git 差异、Python AST 和 TypeScript 编译器核对[选定声明](history-labels.json)，另从新旧结构边分别求上游集合。[入口补测](entrypoints.md) 用同一批正向历史。两类上游结果均不能代替生产运行标签。
- [field.py](field.py) 是原操作者对 M2.1 在线副本的升级实验。输入为上一轮隔离的 `participants` 和输出 JSON 路径，`M3_DOCS` 指定导出目录。另做签名撤权时必须具备原始临时身份。`handoff.py --collect M2席位目录 补测席位目录` 仅用于采集新实验，会写新的固定摘要和签审包，请在独立副本和空输出位置使用。公开包只提供可复验的历史，无法授予新的审批权限。

## 重跑基础与对照测量

受测源提交为 `dcf92997f7334a5d317cbf074a2f805ff0d586f6`。之后的提交保留测量代码和结论。重放采集时使用安装包或该源提交的程序。首次安装需要 npm 依赖，建议从工具的独立检出运行。`npm run eval:m3` 包含 35 题各 30 次进程判定和小样本热更新。运行时间和资源只作观察。

```bash
npm run verify:all
npm run test:coverage
(cd eval/m3 && sha256sum --check --quiet SHA256SUMS)
M3_RAW_GATES="$lab/gates" node eval/m3/rules.mjs 30 > "$lab/rules.json"
node eval/m3/watch.mjs > "$lab/watch.json"
```

大样本给 `watch.mjs` 传 BullMQ 固定版本的源码目录，用 `git archive` 生成，不含 `.git` 和安装依赖。保存至 MCP 可见时间包括等待轮询、发布、读取源码和核实任务。`workflow.py` 从当前受信检出的 HEAD 读取 GitHub workflow，在本机临时构造受检合并树。需要 PyYAML、Node 24.22.3 和已有的 npm 缓存。它不创建或审批远端 PR。

以下是原采集入口。历史工具版本见 [revisions](results.json)。`MAIN`、`CORE`、`WT` 分别是已安装依赖的 main、Core、Phase 1 独立检出。`M2_CLI` 是 M2.1 入口绝对路径。`SAMPLES` 下按仓库短名提供[固定 Git 对象](../m1/frozen/roots.json)。运行前准备这些路径。材料内的 `resolve.json` 与 `navigation.json` 给出了九个同题项目。`baseline.mjs` 加载原 main 的计分器，`interactions.mjs` 使用脚本化签审，不能据此给外部 Agent 的语义判断打分。

```bash
python3 eval/m3/workflow.py "$lab/workflow.json"
python3 eval/run/navigation.py "$lab/navigation.json"
python3 eval/m3/resolve.py "$lab/resolve.json"
node eval/m3/baseline.mjs > "$lab/baseline.json"
node eval/m3/interactions.mjs > "$lab/interactions.json"
python3 eval/m3/directions.py labels "$report/imports" "$lab/labels.json"
python3 eval/m3/directions.py measure "$lab/labels.json" "$lab/directions.json"
python3 eval/m3/ambiguity.py score "$report/signatures" "$lab/ambiguity.json"
python3 eval/m3/readers.py evaluate "$report/business" "$report/readers" "$lab/readers.json"
python3 eval/m3/panel.py gather "$report/readers" "$lab/votes.json"
```

重新出题时用 `directions.py prepare 目录` 生成两套乱序原始文件和目标，令两个独立会话按题号返回真实直接请求行。`ambiguity.py prepare 定位结果 目录` 生成两套仅有意图和候选签名的题，无法判定时选择 0。`readers.py plan 参考目录 四仓报告目录 演示目录 新目录` 分发四份业务报告和两个 PR 案例。读者每人只看一个子目录里的题和附件。`panel.py prepare 读者目录 参考目录` 生成两份独立追问评定表。只发本人材料并禁止访问其他会话、源码与实现，格式见对应的封存答卷。

可选渲染验证从独立 npm 目录加载 `mermaid@11.12.2` 和 `jsdom@26.1.0`。`node eval/m3/mermaid.mjs 依赖目录 文件…` 对 Markdown 中的每个 Mermaid 代码块和单独的 mmd 文件逐一解析。SARIF 用 `quality/release.json` 所列 URL 和 SHA-256 的 2.1.0 Schema 校验。两者都是评测依赖。

## 重做空策略业务试验

[题面和固定版本](transfer-plan.json) · [第一父链](transfer-history.json) · [角色协议](../field/seats.md) · [评分协议](../field/judges.md)

复做已公开题目可以核验流程。要独立判断新版本是否更好，应另选未用仓库，把问题、提交、角色、阈值与参考固定在领题之前。当前协议用两个独立标注者核实源码。只用已审记录判定知识沉淀。答卷交付后由两位新阅卷者交叉评分，计两者交集。正式事实与新答复都覆盖同一要点才得分。读者缺正式 ID 或结构、证据、可用性不成立时可用分为零。错误肯定另列。

用两个新的独立目录，`RUN` 只有操作者可读写，`REPORT` 存待复核材料。设置 `BASECLI`、`M2_CLI`、`CANDIDATE` 为三个版本的 `src/cli.mjs` 绝对路径。`MAIN` 含上述分词器。仓库需有三版程序的 Git 对象，受测 Git 源库的 HEAD 需为固定提交，`origin` 为 [Django Redis 公开仓库](https://github.com/jazzband/django-redis.git)。以下运行不覆盖封存资料。

```bash
export RUN="$(mktemp -d)" REPORT="$(mktemp -d)"
mkdir -p "$RUN/tmp" "$RUN/participants" "$RUN/repos"
cp eval/field/seats.md "$RUN/participants/protocol.md"
cp -R "$report/transfer/oracle" "$report/transfer/final-labels" "$REPORT/"
git init -q --bare "$RUN/repos/django-redis"
git -C "$RUN/repos/django-redis" fetch --update-shallow --no-tags "$repos/django-redis" "$rev:refs/heads/study"
git -C "$RUN/repos/django-redis" symbolic-ref HEAD refs/heads/study
git -C "$RUN/repos/django-redis" remote add origin https://github.com/jazzband/django-redis.git
python3 eval/m3/transfer.py build
python3 eval/m3/transfer.py advance quartz
```

1. `quartz`、`topaz`、`jasper` 各自重复。给每个新会话本人的 `tool.py` 路径和角色协议，其余材料不可见。分析者和复核者从空状态分开领题。先完成 `leaf` 与 `blind` 两次封存，再逐阶段运行 `advance 代号`。同一角色续用原会话，补证机会每阶段一次。到 `read` 时启用新的无源码读者，封存后再执行一次 `advance` 收集记录。不要向受试者反馈分数。角色工具限制命令，受试者须主动遵守材料边界，此设计没有提供敌对多用户隔离。
2. 三组全部封存后执行第一段。历史检查分别在全新库重签每个原始动作，比较强制全量与增量的表、投影和状态，另在副本撤销直接请求。没有临时评测私钥的读者使用前面的 `handoff.py` 复验已签结果。
3. 指派两个全新独立评测者，各自只读 `RUN/judging/westwind` 或 `eastwind` 下的协议、匿名卷和源文件，在本席 `scores` 目录写评定。全部封存后执行第二段。`score` 写入当前试验的 `REPORT/result.json`，不得覆盖先前的选择结果。

```bash
python3 eval/m3/transfer.py sources
python3 eval/m3/transfer.py walk
for arm in quartz topaz jasper; do
  node eval/field/validate.mjs "$REPORT" --transfer --tokens "$arm" > "$REPORT/panels/$arm/verified.json"
done
python3 eval/m3/transfer.py prepare
```

```bash
python3 eval/m3/transfer.py collect
python3 eval/m3/transfer.py score --tokens
python3 eval/m3/transfer.py verify
```

`replay.py 目录 --emit` 从已收集的材料计算汇总。`archive.py 目录 --write 新文件.zip` 仅用于封存已审公开材料，要求目录和受信版本的题目与结果一致。发布前检查项目许可、身份、敏感字段与原始输出，禁止把私有运行目录、工作库或私钥放入档案。
