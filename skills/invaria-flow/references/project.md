# 可选的业务精读图

接手陌生仓库时先运行 [analyze.py](../scripts/analyze.py)。当某个功能需要人工核对业务含义、事务边界或真实请求结果，再用 [project_map.py](../scripts/project_map.py) 组织已核对的材料。它读取本地输入和指定源码，不运行被分析项目。产物是一份可离线打开的 HTML。

## 第一层只标注功能与模块

在选定的源码版本上写 `invaria-project/1` JSON。下面是 Invaria 仓库另附的口袋图书馆示例的最小子集。真实项目请替换标识、说明、版本和代码位置。一个角色可直接用 `refs` 证明，无需先画完整流程。

```json
{
  "schema": "invaria-project/1",
  "id": "library",
  "title": "口袋图书馆",
  "summary": "读者可以按书名申请借书。",
  "pin": "09f17b1c797bf67c61ca1bfde7a254a1d40fa4cf",
  "modules": [
    {"id": "desk", "title": "借阅台", "files": ["desk.py"], "summary": "受理借书请求。"}
  ],
  "features": [{
    "id": "borrow",
    "title": "借书",
    "actor": "读者",
    "summary": "读者提供姓名和书名。",
    "entry": {"file": "desk.py", "line": 16, "match": "def borrow(db, reader, book):"},
    "roles": [{
      "module": "desk",
      "mode": "entry",
      "label": "受理申请",
      "refs": [{"file": "desk.py", "line": 16, "match": "def borrow(db, reader, book):"}]
    }]
  }]
}
```

在 Skill 目录运行以下命令。给 `--repo` 指定源码根目录，`--html` 指向一个尚不存在的文件。省略 `--html` 只检查输入。网页默认打开 `#links`，可切换到 `#matrix`。点击功能、模块或连线可查声明依据。

```sh
python3 -B -X utf8 scripts/project_map.py project.json --repo /path/to/repo --context 3 --html project.html
python3 -B -X utf8 scripts/project_map.py project.json --repo /path/to/repo --context 3 --verify-html project.html
```

- `pin` 使用 Git 当前完整提交号，或 [scan.py](../scripts/scan.py) 的快照哈希搭配 `--index`。前者核对 HEAD 与引用文件的提交内容，后者要求所有引用均在扫描清单中。行号从 1 开始，`match` 为该行实际包含的片段。源码和测试文件名使用仓库相对路径。
- 每个功能只有一个 `entry` 角色。其他模块角色可用 `action`、`conditional` 或 `trigger`。每个文件只归属一个模块。直接引用必须落在该模块文件内。图上空白表示没有标注直接参与。
- 可选的 `relations` 中每项用 `source`、`target`、`when`、`ref` 声明功能联动。若发起方有流程，另写触发步骤 `node`。接收方不能共用同一调用点时用 `targetRef` 指明接收入口。关联不代表两次请求必然处于同一事务。

## 仅展开需要核对的功能

给功能增加 `flow`，指向同目录的 `<功能 id>.flow.json`，例如 `borrow.flow.json`。按 [业务图格式](graph.md) 编写 `invaria-flow/1`，使 `id` 和 `pin` 与项目一致。每个节点都要在对应角色的 `nodes` 中出现，且有落在该模块文件内的源码引用。可同时保留角色级 `refs`。若传入 `--index`，还会检查操作声明、保护范围及节点是否有操作内部的引用。

- `edges` 保留失败、提前退出、汇合与回环。每条边写清 `when` 和 `signal`，回边用 `kind: "loop"`。场景只高亮实际经过的边。未进入该场景的节点、路径和其他结果仍可查看。
- `scenarios[].walk` 按实际经过顺序列出节点，重复经过就重复记录。示意场景用 `illustration: true`。有运行记录的场景用项目内唯一的 `proof` 编号。只有编号时不显示实测结果。
- 功能可用 `boundary.summary` 与 `boundary.refs` 解释事务、锁和数据库约束。用 `tests` 标注测试断言及行号。测试声明和实际运行结果应分别记录。

## 绑定观察与复核版本

传入 `--receipts receipts.json` 时，文件需含 `schema` 为 `invaria-receipts/1`、相同的 `pin`、实验范围 `scope` 及 `runs` 列表。每条记录的 `id` 等于场景的 `proof`，`feature` 和 `scenario` 指明对应场景。`setup`、`request`、`response` 记录条件、入口和原始结果。`changes` 逐字段记录 `field`、`before`、`after`。`trace` 的每个事件给出 `node`、`file`、`line`、`event`，步骤顺序必须匹配场景，行号必须在本步骤负责模块的引用中。

报告会返回规范化 JSON 的 `receiptsSha256`。复核回执后可将该值写回项目同名字段，防止响应、事件或状态对比发生未察觉的改动。只有独立复跑才能确认原始实验。核对后按同样参数运行 `--verify-html` 检查离线文件是否仍能复现。

`--changes` 还要求项目有完整 Git 基线提交 `base`。它只附加已引用文件的差异，适合人工定位。详细 PR 影响仍由 `analyze.py` 对比两个版本。导出前核对需要共享的源码、测试、响应与差异，`--context` 控制每个引用点两侧额外包含的行数，范围为 0 到 8。

## 在自动图查看已有请求

有核对过的业务图和外部实验时，在 [analyze.py](../scripts/analyze.py) 命令中明确附上 `--observations project.json receipts.json`。使用 `--head` 固定 Git 提交，或用 `--base` 比较两个版本。回执只挂到新版。项目必须写入对应的 `receiptsSha256`。未传这两个文件时，自动图不会寻找或运行回放脚本。

分析器按同一提交核对业务图、步骤、记录顺序和源码哈希，连同业务图引用的 SQL 约束一并检查。声明了 `operations` 时还会使用 Python 或 Java 索引检查声明与保护范围。功能的 `entry` 必须精确指出新版可见函数的文件和声明行，且该函数范围内有本次记录的事件。找不到唯一声明、引用超出所选范围或版本不符时停止生成。候补转借从还书请求触发，记录中的请求名可以与对应的函数名不同。

点开函数，按场景对照准备条件、请求、原始回复与字段变化。`analysis.json` 中的 `functions[].observations` 保留这些字段，`trace` 逐项列出原业务步骤的名称、事件、文件和行号。重复经过的步骤会重复出现。有对应摘录时可点开源码。记录可能跨模块，只保留实际采集点，不补画中间调用。

`observationSource` 保存提交、实验范围和来源指纹。哈希能检查材料是否一致，实验本身的可信度需独立复跑。场景不会添加控制流边，不代表其他分支被覆盖，也不改变问题数量或退出码判定。

Invaria 仓库的 `examples/pocket-library/README.md` 提供完整工程、四张可编辑图和 17 次本地 SQLite 请求的复现步骤。单独安装 Skill 时不需要这些示例文件。
