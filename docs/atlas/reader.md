# 仓库阅读器

打开单文件 `Invaria-Reader.html` 或工具包中的 `index.html` 就能离线阅读。首屏从 SCAU-Link 的套餐日期开始。其他仓库按来源分组。页面里已经包含图、标注过的代码片段和版本信息，只有点开 GitHub 原文件才需要联网。

## 阅读一条路径

1. 选择要解释的问题。沿当前路径读条件，点击旁边的其他结果切换分支。“全部分支”列出所有出口，带回转箭头的边会再次经过已读节点。长路径可以直接跳到起点或结果。手机屏幕上的数字按钮可展开路径列表。
2. 点节点查看理由、所属实体和源码。虚拟实体用于把散落的实参或中间值放在一起理解，不代表仓库中存在同名类。同一仓库中标注为相同实体的节点可一起查阅。
3. 从“对应源码”看最少一段。文件、符号、行号和高亮记录了判断依据。紫色下划线和“相关源码”都可跳转。关系也可以是一个类型声明、对照实现或测试，具体看问题描述。外部库、服务和未确定的目标单列。点击“并排对照”同时查看前后两段。
4. “关键代码”把同一问题的几处原文放在一起。省略号表示中间还有未展示的行。点“查看上下文”读完整片段，再从“回到业务图”反查节点。点“回到关键代码”或从刚打开的上下文按浏览器后退，回到原卡片。共同缩进只在显示时折叠，复制按钮保留原文。只有附带问题清单的图才有此入口。
5. 左右方向键移动到前后步骤。Esc 关闭弹窗、退出放大或退回上一段。× 关闭源码。Ctrl K 或 ⌘ K 搜索已收录的节点和符号。复制链接可以保留当前路径、回环次数与片段顺序。接收方需有相同的 HTML，文件路径不同时可把 `#atlas/…` 或 `#formal/…` 片段附到接收方的文件地址。

“来源与范围”给出版本、来源文件指纹、片段覆盖和许可。静态解读只覆盖已标注的功能，不能据此推断应用实际运行过，也不能保证已找齐动态派发目标。可选的“并发状态图”是单独的有限模型示例，不会对其他仓库套用它的结论。

## 从快照重建

在阅读器包或完整工程根目录运行以下命令。使用 Node.js 24 或更新版本。无需安装 npm 包、Java、数据库或目标工程的运行环境。

```sh
node scripts/atlas.mjs --check
node scripts/build-atlas.mjs
node scripts/build-atlas.mjs output/graphs.html --no-formal
```

默认生成 `output/Invaria-reader.html`。第一条命令检查内置图和摘录是否一致，列出图规模、首段行数中位数、外部依赖数等结构指标。它无法代替与仓库原文核对，也不代表用户完成任务的成功率。第二条命令在存在 `formal/` 时加入随包的状态图。第三条只保留多仓库图。已有的同名输出会被替换。

## 把自己的图导出成单文件

先写好 `invaria-flow/1` 图，或用独立的 `invaria-flow` Skill 产出。参考 `examples/atlas/scau.flow.json`。构建器使用已标注的关系，不会凭函数同名自行猜测依赖。以下命令只导出指定图，不混入内置图和形式模型。

```sh
node scripts/build-atlas.mjs output/mine.html --graph ./mine.flow.json --repo /path/to/checkout
```

可重复传入多组 `--graph 文件 --repo 目录`，每张图使用唯一 `id`。常规模式要求本机安装 Git，`--repo` 指向仓库根目录。`pin` 是完整提交号，且必须等于该目录的 HEAD。只读图中指定的文件与许可文件，不运行目标代码。工作区原文须匹配相应 Git 对象，换行统一为 LF。输入使用 UTF-8，单个来源文件最多 8 MiB，路径相对仓库根目录，使用正斜线，禁止符号链接和越界路径。

### 没有 Git 的本地示例

如已用 `scan.py` 生成索引，可给 `--repo` 后面加上 `--index 索引目录`。此时图的 `pin` 填 `manifest.json` 里的 `snapshot`。工具核对该文件清单的 SHA-256 和每个引用文件的原始字节摘要，既不调用 Git，也不读取数据库。该模式没有 GitHub 固定提交链接。以下示例在完整工程根目录运行，独立使用时将 `skills/invaria-flow` 替换为解压后的 Skill 目录。

```sh
python -B skills/invaria-flow/scripts/scan.py skills/invaria-flow/references/example --out output/display-index --jobs 1
node scripts/build-atlas.mjs output/display.html --graph skills/invaria-flow/references/example/display.flow.json --repo skills/invaria-flow/references/example --index output/display-index
```

### 标注要点

- 顶层填写 `schema`、`id`、`pin`、`title`、`start`、`nodes`、`edges`。`focus` 可以指向最能解释问题的步骤。`repo` 可选，格式为 GitHub 的 `组织/仓库`，用于按仓库分组和跳转原文件。`name`、`language`、`purpose`、`boundary` 分别说明项目、语言、用户问题与推论范围。
- 每个节点都要有 `id`、`kind`、`label` 和非空的 `refs`。用 `summary` 写清结果，用 `entity` 关联实体。仅为理解而归组的实体加 `virtual: true`。终点加 `terminal: true`。每条边填写 `id`、`from`、`to`、`when` 和 `signal`。回环使用 `kind: "loop"`。
- 节点直接引用的证据放在 `refs`，按需查阅的定义放在顶层 `context`。每段填写唯一 `id`、`file`、`line`、`match`、`symbol` 和 `why`。`start` 和 `end` 是包含关键行的闭区间，默认只摘录 `line`。每段最多 18 行，必须保留必要条件、作用域和返回值。更长的上下文拆成有明确关系的片段，校验器不会截掉后半段。
- 在当前片段的 `deps` 里写 `{"to":"另一个片段的 id","why":"要解决的问题"}`。补充当前片段内的 `line` 和精确的 `symbol` 后，可直接点源码中的词跳转。外部依赖填写 `external`、`why` 和 `type`，类型为 `standard`、`library`、`service` 或 `dynamic`。
- 完整情景用 `scenarios` 数组，每项含 `id`、`label`、从起点到终点的节点序列 `walk`，以及 `illustration: true` 或已具备的 `proof` 之一。重复节点保留在序列中。未提供情景时从“全部分支”阅读。

### 给自己的图增加“关键代码”

在图的顶层直接写入可选的 `reading`。下例对应昵称微例，行号来自同一张图的两段已核对原文。导出后可一键看完问题、答案和两处依据，无需测评文件或独立的验证包。

```json
{
  "reading": {
    "question": "昵称只包含空格时显示什么？",
    "answer": "清理后昵称为空，所以显示账号名。",
    "required": [
      {"ref": "choose", "lines": "6,9-11"},
      {"ref": "clean"}
    ],
    "note": "限于 profile.display_name 的返回值。"
  }
}
```

`question` 和 `answer` 是必填的非空文本，`note` 可省略。`required` 按阅读顺序列出 1 至 32 个本图片段，`ref` 不可重复。建议把最能解释结果的证据放在前面。初次显示前 4 处，点顶部“还可核对”按说明直达其余代码，或在底部全部展开。`lines` 是可选的原文件行号字符串，仅允许升序、无重叠的正整数或闭区间，用英文逗号分隔且不含空格。省略时展示已有片段的完整区间。不存在的片段和超出原范围的行号都会导致构建失败。

### 加入内置目录

将图放在 `examples/atlas/market.flow.json`，图的 `id` 设为 `market`，再运行以下命令。第一条写入小型快照。第二条从原仓库重新生成并核对快照，不改文件。

```sh
node scripts/atlas.mjs market /path/to/checkout
node scripts/atlas.mjs --check market /path/to/checkout
node scripts/build-atlas.mjs
```

内置目录中的图优先采用自己的 `reading`。未提供时可复用 `docs/atlas/questions.json` 的同版本问题和行号，只取显示需要的字段。内置问题还可通过 `first` 列出优先展示的片段 ID。其他片段按原顺序收在“核对来源与例外”中，需要时展开。通过 `--graph` 导出个人报告时不查找此文件。

**分享前请检查内容。** HTML 会内嵌图中的文字、文件名、指定代码和许可。Git 模式可用 `licenseFile` 指定许可文件，否则按顺序寻找 `LICENSE`、`LICENSE-CODE`、`LICENSE.md`、`COPYING`。本地索引模式仅可读取索引覆盖的文件，不自动附加许可。请核对分享权限、许可要求和敏感数据。摘要用于发现变化，不能证明材料作者的身份。
