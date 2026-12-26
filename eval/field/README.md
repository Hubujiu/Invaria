# 如何复核 M2 无预设端点试验

[预注册条件](PLAN.md) · [角色协议](seats.md) · [计分](scoring.md) · [阅卷协议](judges.md)

## 已封存的结果

使用 Node ≥ 24.8、Python 3.12 和解压的原始资料。`REPORT` 指包含 `panels` 和 `result.json` 的目录。离线复核只需要评测器和公开资料，无需私钥、外部 Agent、历史 Git 副本或 Invaria 安装。

```sh
export REPORT=/path/to/results
export RUN="$(mktemp -d)"
export PYTHONDONTWRITEBYTECODE=1
python3 eval/field/controls.py
python3 eval/field/recheck.py
```

- `validate.mjs` 对照封存的 [SHA-256](labels.sha256)，从每次 CLI 原始返回复验 Ed25519 签署动作、版本先后、盲答隔离、角色权限、正式预览与审批结果、原始 Git 对象和证据的字节范围及行列。独立判断在签署之外。时间为本机观察值。文件哈希用于一致性检查，不能代替外部信任根。
- `evaluate.py` 逐跳核对声明、调用与写请求、组合依赖顺序、规则见证和读者引用。`mark.py` 用正式记录与答卷重建匿名文本，按两位评测者的保守交集计分。路径、语义、追问、盲答和历史分开。仅凭围绕答案的记录能确认得分计算，不能证明正确性等同于真实业务运行。
- `controls.py` 只修改临时副本。检查参考、签署或代码被改动，读者丢失引用，新旧成绩相同，回归已有完整题等情况。合成的反例不计入产品评分。
- 若需重新分词，将 `MAIN` 指向带 `gpt-tokenizer@3.4.0` 的本地 npm 项目，运行 `python3 eval/field/recheck.py --tokens`。按每条 CLI 的参数 JSON、stdout、stderr 分开用 `o200k_base` 计数。分列原题与提交答卷，含重复返回。模型输入、缓存、输出、内部用量与费用未获得，不能据此计算模型成本。角色耗时从发题到封存，包含调度和并行时间。总和不是实际墙钟时间。CLI 失败、协议阻断单列。
- 原始审批操作需要临时私钥，不能用公开档案发起新审批。发布物包含两种解析方式的逐步表摘要、读模型摘要、证据指纹和成本，以及复核控制动作的原始签名。重新运行整个实验需要新身份和新会话，ID 和业务措辞会变化。

## 重做运行

首次语料和问题已公开，重做用于复现流程。要独立证明改进须另选陌生仓库并在揭题前固定候选版本。所有源仓仅作为数据，不执行其代码。`RUN` 是新建的私有目录，`REPORT` 是另一个空目录。复制原始资料的 `check`、`oracle` 和 `final-labels`，用 `sources/manifest.json` 中的 URL 和 [固定版本](trees.txt) 准备 `RUN/repos/仓库名`（含 [第一父链](history.json)，HEAD 为给定提交）。将 `bfd2461` 和 `746e9d2` 分别用 `git archive` 展开至 `RUN/stable` 与 `RUN/candidate`，各自运行 `npm ci --ignore-scripts`。安装的依赖与锁文件一致。不要把这两个目录作为被分析仓库。

```sh
mkdir -p "$RUN/tmp" "$RUN/participants"
cp eval/field/seats.md "$RUN/participants/protocol.md"
python3 eval/field/sources.py
python3 eval/field/panel.py build
python3 eval/field/panel.py advance iris
```

按 `panel.py` 中 ARMS 的顺序逐份执行。每份两位全新、无父上下文 Agent 分别领取分析和复核工具。只交付角色协议和各自的 `tool.py` 路径。只有当前阶段的所有参与者封存后才能再次运行 `advance`。同一角色续用原会话，直到 `read` 阶段另开第三个无源码会话。末次 `advance` 收集读者记录。没有调试反馈和重抽。隔离视图与包装器限制 CLI 权限。受试者按协议只操作本席工具，运行环境不是互不信任用户之间的安全沙箱。

```sh
python3 eval/field/sources.py
python3 eval/field/walk.py iris
node eval/field/validate.mjs "$REPORT" --tokens iris > "$REPORT/panels/iris/verified.json"
```

对每份分别执行。`walk.py` 在两份空库上重新签署原始动作，要求与原始回执完全一致。每一步全量重建语法和增量更新各一次，共用相同的已签历史。增量失效和重定位与全量版逐步比对。另存独立数据库撤销直接请求，不改原件。

所有答卷齐全才运行 `python3 eval/field/mark.py prepare`。各派一位新的独立阅卷者到 `RUN/judging/westwind` 和 `RUN/judging/eastwind`，只读本席协议和匿名材料。两份均封存后运行 `python3 eval/field/mark.py collect`。采用原 21 题的 [评分及回放](../m2/README.md)，在 `REPORT/regression` 保留 `frozen-metrics.json`、`controls.json` 和 `replay.log`。最后执行 `python3 eval/field/evaluate.py`。原失败诊断可另设 `OLDREP` 指向原始试验档案后运行 `python3 eval/field/diagnose.py`。
为区别配置触发的重审和确实改到业务操作的撤回，请在读者封存后另行运行 `python3 eval/field/edit.py`。它依照[额外对照](edits.md)建立隔离 Git 对象，逐一生成 `edit.json`。此操作与实际第一父历史单独列示。

`python3 eval/field/classify.py` 从 Git 比较每条第一父链中引用文件与项目配置的改动位置。执行 `evaluate.py` 且归档齐全后，使用 `python3 eval/field/release.py /外部目录/knowledge.zip` 生成可复核的离线资料。最后运行 `python3 eval/field/report.py`，将分数、参考、评语、提交 ID、控制实验和公开清单摘要写入 `results.json`。核对原始包时应首先比对 `SHA256SUMS` 文件的 SHA-256 和已提交的 `sealedResults`。

`revisit.py` 只复用早期失败位置的命令，验证私有字段登记及两次 `task show` 的规则提示。`ARCHIVE` 指向 `3697e70` 的历史评测器，`OLDENV` 和 `OLDREP` 分别是原运行私有目录和公开资料。`SAMPLES` 指向原仓库样本，`BASECLI` 和 `CANDIDATE` 分别指向两版运行入口。该诊断依赖原临时身份，不随公开包重新签名。公开资料中只保留对照输出。若参试者登记的唯一写入指向另一目标，在独立副本也测试其撤销。目标见证仍标为缺失，不能因此得到结构分。

评测操作者还可用 `python3 eval/field/compat.py /干净安装目录/node_modules/invaria/src/cli.mjs` 打开两版的原始 SQLite 备份。它在相同的根、策略与版本上比对应用升级前后的查询、表内容和授权状态，确认空同步没有重解析。原试点里的普通摘要不会自动得到另一版才有的审核状态。该项没有改变仓库根，不验证迁移到另一台机器。
