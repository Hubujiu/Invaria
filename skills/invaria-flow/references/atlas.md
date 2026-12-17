# 一次构建功能与模块地图

[analyze.py](../scripts/analyze.py) 从源码提取可复核的事实，生成一个能直接打开的离线 HTML。先构建再决定哪些入口值得起业务名。首次运行不需要模型、业务说明、图文件、数据库或网络。

## 在自己的仓库运行

下面的 `$skill` 指向包含 `SKILL.md` 的目录，`$repo` 指向待分析目录，`$out` 指向仓库外的新目录。使用 Python 3.12。第一条命令建立地图，第二条用同一输入重新计算并比对，保留原输出。

```sh
python -B -X utf8 "$skill/scripts/analyze.py" "$repo" --out "$out"
python -B -X utf8 "$skill/scripts/analyze.py" "$repo" --verify "$out"
```

打开 `$out/index.html`。从功能点进业务流程，沿箭头读条件和出口，再选节点查调用、返回、异常、测试和文件位置。查看“源控制流”可核对展开后的每次判断。找不到目标时，按 `/` 搜索函数、文件或结果值，核对分析范围与诊断。

默认入口都是已声明的 HTTP 处理函数且超过 6 个时，总览先按定义模块分组。“逐项查看调用”可切回入口与上下游关系。局部路径取自注册处，追查请求去向还需核对挂载位置。

| 产物 | 复核内容 |
| --- | --- |
| `analysis.json` | `invaria-analysis/1`。含版本、文件哈希、入口与模块、函数事实、诊断、发现和可选的 PR、模型。 |
| `labels.template.json` | 可选业务名的起点。仅包含可命名的函数和模块及其绑定信息，另可指定少量步骤标题。 |
| `manifest.json` | `invaria-build/1`。记录快照摘要、输入源文件、参与构建的工具和产物哈希。 |
| `index.html` | 离线查看。加 `--facts-only` 可跳过 HTML 和源码摘录。JSON 中仍可能有表达式、断言和业务数据。 |

单仓库的分析 JSON 达到 8 MiB 时，构建器自动把同一份数据分段压缩进 HTML。浏览器读入整个文件，先解码索引，再按需解码函数详情、搜索词和源码摘录。无需服务器或额外安装。分享 HTML 时要按完整报告检查敏感信息。小型报告和多项目合集仍直接内嵌 JSON。

大图需要支持 `DecompressionStream` 的浏览器。若提示分段损坏，把原命令中的 `--out` 换成 `--verify` 核对产物。处理数据时可直接读取 `analysis.json`。[分段模块](../scripts/atlas_segments.py) 的 `restore(page)` 可从大图 HTML 字节还原报告字典，不执行网页脚本。

## 用两个文件复现一次遗漏

没有现成项目时，在一个空白目录下建立 `service`，将以下两段代码分别保存到指定文件。使用 UTF-8、LF 换行并在末尾保留一个换行符。样例只做静态分析。

`service/checks.py` 决定包裹去向。

```python
def route(damaged, known):
    if damaged:
        return "REVIEW"
    if known:
        return "SORT"
    return "RETURN"
```

`service/desk.py` 负责给操作员答复。

```python
from checks import route

def receive(damaged, known):
    state = route(damaged, known)
    match state:
        case "SORT":
            return "上分拣带"
        case "RETURN":
            return "退回"
```

```sh
python -B -X utf8 "$skill/scripts/analyze.py" service --out first
```

打开 `first/index.html`。从 `receive` 可以到达 `desk.py` 和 `checks.py` 两个模块。第 4 行调用 `route`。包裹破损时，`checks.py` 第 3 行给出 `REVIEW`。窗口第 5 行的分流只列了 `SORT` 和 `RETURN`，剩余路径隐式返回 `None`。红色悬空箭头标出待核对的结果。源码里仍然只有原先的两种处理和隐式出口。这里只能说明到达该路径时的行为，还需业务规则判断是否应给出人工复核答复。

### 只给需要解释的节点命名

把模板中需要的条目另存为 `labels.json`。下例使用上述文件的真实哈希。如果换行、解析范围或源文件不同，请先比对源码，改用自己这一版模板的绑定值。

```json
{
  "schema": "invaria-labels/1",
  "functions": {
    "desk.py::receive": {
      "hash": "24eec3115b10d9ed2c7d0f32eb70d3c7102f313c5956389d6f3d928b5ee3fa50",
      "title": "接收包裹",
      "actor": "操作员",
      "summary": "按分流结果显示处理去向。"
    },
    "checks.py::route": {
      "hash": "fbcdc5db5781bb4867ca7dc6d2868bae5b8ebb9c279eb824cf529afaef253458",
      "title": "检查破损和识别结果"
    }
  },
  "modules": {
    "desk.py": {"hash": "fefcf20c5794e77aa3171d39c17833b8c7e469492839f0f2b7e04b6c25f2d8db", "title": "收件窗口"},
    "checks.py": {"hash": "9807da5eefc8358701139f355e0b156a5b99566b426245b91d365cff6868144b", "title": "分流规则"}
  },
  "steps": {"desk.py::receive": {"5.match": "包裹送往哪里"}}
}
```

- 保留模板的精确 ID 和 `hash`。函数绑定包括函数 ID、所在文件哈希、已解析直接调用目标和接口注册所依赖文件的哈希。模块绑定到相应源文件。目标文件变更也可能要求重新核对调用方的名称。
- 函数和模块可填写 `title`、`summary`、`actor`，标题必填，显示字段各不超过 500 字符。`steps` 使用“行号.节点种类”，按 `functions[].cfg.nodes` 的实际值填写。地址必须唯一，标题最多 80 字符，所属函数必须在标签的 `functions` 中。
- 只翻译有证据的职责和动作。角色、名称与解释需人工核对。脚本拒绝过期哈希、未知 ID、歧义步骤以及用标签增加调用、边或分析结论的尝试。即使哈希通过，也要核对标题是否忠实于源码。

### 加入已确认的架构规则

示例规定窗口可以调用分流规则，分流规则不能反向调用窗口，禁止跨文件调用环。保存为 `policy.json`。用于真实项目时，先核对项目明确规定的边界，未确认规则时省略 `--policy`。

```json
{
  "schema": "invaria-policy/1",
  "forbidCycles": true,
  "layers": [
    {"id": "窗口", "include": ["desk.py"], "allows": ["规则"]},
    {"id": "规则", "include": ["checks.py"], "allows": []}
  ]
}
```

```sh
python -B -X utf8 "$skill/scripts/analyze.py" service --entry desk.py::receive --labels labels.json --policy policy.json --out named
python -B -X utf8 "$skill/scripts/analyze.py" service --entry desk.py::receive --labels labels.json --policy policy.json --verify named
```

`named` 里的功能名变为“接收包裹”，`REVIEW` 提示仍然存在。仅把判断改成更短的写法不会证明它被处理。若业务确认要给出复核答复，可在隔离的样例中追加下列分支，与原来的 `case` 对齐。

```python
        case "REVIEW":
            return "转人工复核"
```

再次核对 `named` 会因旧标签或输入不一致失败。对修改后的代码先做一次无标签构建，核对新增分支、出口和断言，复审受影响的名称后更新绑定。保留旧版，创建新输出以便对照。

## 怎么得出每条线

一个 HTTP 地址也可能服务多项业务。[GraphQL 功能](graphql.md) 单独从根字段查声明与处理位置。Python 原生分析可提取 Graphene 的静态声明。用 `--graphql-schema` 显式读取单份契约时，按文件记录来源，契约本身不增加任何函数或调用边。

- **入口声明**。默认优先显示可核对的 HTTP 注册。看 `entrySummary`、`entries[].primary` 和 `declarations`。原生解析器可识别部分 FastAPI、Flask、Django、Express 和 Go `net/http` 注册。核对 `method`、`path`、`file` 和 `line`。`*` 表示没有单一明确方法，`prefix` 只记录能确认的局部前缀。Django 的 `urlpatterns` 保留局部路由模式，静态定位到函数视图或可核对的类视图 `dispatch`。声明不保证已挂载、最终地址或运行可达。动态注册与有歧义的目标需查诊断和源码。
- **HTTP 响应**。已绑定的处理函数中，`responses` 可记录设置状态、发送、返回或抛出异常的源码位置与条件。Python 仅记录可识别的 FastAPI、Flask 写法中显式给出的整数状态码。没有 `status` 时勿补默认值。函数的隐式返回不能代表 HTTP 响应，客户端实际收到什么仍需运行证据。
- **候选入口**。排除测试定义及测试对入口的引用，按已解析调用关系找没有外来调用的强连通分量。优先列其中公开函数，没有公开函数时选一个局部函数作候选。用命令入口、消息消费者和依赖注入配置校正。可重复用 `--entry` 指定入口，显式选择优先。
- **功能到模块**。每个包含业务定义的源文件构成一个模块。`entries[].paths` 给出到各模块的一条最短静态调用路径，包含调用行。不同分支上的模块可能互斥，连线不代表运行顺序。每个入口最多追踪 300 个函数，`truncated=true` 时注明仍有未展开调用。
- **函数内部**。`cfg` 保存解析器能确认的控制流。可折叠的 Python 字面量 `match` 分支会另给 `view`，每条简化边的 `evidence` 指回 `cfg.edges` 的从零开始的下标。遇到复杂条件、循环、异常处理或无法保真折叠的步骤，保留原图。无可靠控制流时只列提取到的声明、条件、调用和出口。复核 `cfg.limitations` 与文件诊断。
- **遗漏结果**。核对具体的生产者和消费者、结果是否被改写、分流能否匹配、是否有兜底和后续处理。Python 原生规则针对可定位的调用、相邻结果变量或直接调用、可判断的字面量分流和隐式空返回。显式兜底、只出现普通 `if` 或只有类型标注时，不能据此认定缺失。装饰器、动态派发和复杂上下文可能仅留下候选或诊断。
- **架构边界**。只用非测试代码中已解析的跨文件直接调用。按仓库相对路径匹配层，规则不可重叠。`allows` 列允许直接调用的其他层，不自动授予传递权限。未归层文件见 `architecture.unclassified`。声明了层时，用 `architecture.coverage` 比较 `checkedCalls` 与 `calls`，按 `unchecked` 复核无法检查的调用点。每个存在跨文件环的强连通分量给出一条实际闭环。只有显式禁环时才算策略违规。详见[架构审查](architecture.md)。
- **人工深化**。需要按业务职责合并多个文件、展开跨函数场景或绑定运行回执时，使用[项目图](project.md)和[业务图协议](graph.md)。追查 Java 监视器、声明类和表结构时使用[独立索引](indexing.md)。这些索引与自动地图的产物不可混用。

## 范围、依赖与降级

默认读取工作区的普通文件，包括未提交改动。`--head` 从本地 Git 提交读取，`--base` 启用[单个 PR 对照](pr-context.md)，此时省略 `--head` 默认用 `HEAD`。`pin` 对应提交或工作区内容指纹，`snapshot` 按选中文件路径与原始字节哈希计算。

- `--include`、`--exclude` 均可重复，按相对路径匹配，使用正斜杠、区分大小写的通配模式。`*` 可跨目录。排除优先。链接、子模块、常见依赖目录与构建目录会被略过，详见 [source_snapshot.py](../scripts/source_snapshot.py)。单个文件最多 8 MiB，源文件合计最多 512 MiB。大项目可先按业务目录限定范围，保留调用者、被调方和测试。仅用 `--entry` 不会缩小解析范围。
- 大仓库审查建议先用 `--base` 配合 `--focus-pr`。此选项在完成两版采集、策略检查和对照后，保留变更函数、直接上下游、相关测试与候选、发现及证据。此时总览从变更及其邻近函数出发，不能据此认定真实业务入口。指定的 `--entry` 也会保留。查看 `scope.focusPr` 了解完整范围和实际展示数量。调用带 `outside=true` 时，`target` 仍已解析，可按源位置核对，或去掉 `--focus-pr` 构建完整地图。文件哈希、PR 对照和自动检查仍针对选定的全部源文件。
- `--title` 设置项目标题。`--context` 为每个源码锚点两侧再展示 0 至 8 行，默认 0。报告只包含选定证据，不能代替对完整函数和真实运行环境的审查。
- Python 原生分析默认从仓库根和 `src/` 解析模块。若项目明确把 `scripts/` 作为导入根，可加 `--python-root scripts`，使 `from checks import route` 能对应 `scripts/checks.py`。可重复指定仓库相对目录，仅支持 `--engine auto` 和 `native`。每个目录在至少一版中须有选中的 Python 源文件。重名模块和标准库冲突需复核。该选项不调整进程的导入路径，声明记录在 `scope.pythonRoots`，核验时原样传入。
- 默认 `--engine auto` 按语言选解析器。Python 用标准库 AST。JS、TS 和 Go 优先用[原生解析器](native-facts.md)，工具不可用时尝试 [Tree-sitter](universal.md)。Java、Rust、C# 需要对应的树语法包。Java 自动模式把声明的保护范围和控制流放在同一张图中。`--engine native` 的 Java 路径保留声明与候选索引接口，也使用 Tree-sitter。依赖缺失时没有另一套手写语法可用。
- `--engine native` 和 `--engine universal` 要求指定解析器可用。自动模式检查 `engines[].fallback`、`skipped` 和 `diagnostics`。若整个选择范围都无可用解析器，构建会失败。未支持的扩展名可能根本未进入源文件清单。需对照项目文件清单，明确哪些语言、运行时注册、异步交接或跨服务调用未分析。
- `--model` 可重复添加已审阅的[有限状态模型](formal.md)。默认检查器直接遍历该模型的有限状态。需要外部复核时显式指定可信的 `--everystate`。只按实际检查项目报告，导出 TLA+ 文件本身不能说明外部工具已运行。
- `--observations project.json receipts.json` 可把已有的[项目回执](project.md)附在可唯一定位的入口上。需要用 `--head` 或 `--base` 固定 Git 提交，并在项目中记录 `receiptsSha256`。脚本先核对新版回执和实验范围，再按 `--focus-pr` 缩小展示范围，保留有回执的函数。查 `observationSource` 核实版本和实验范围。这些记录不修改静态控制流，也不能代替对当前环境的复测。

## 核验与自动检查

`--verify` 用同样的版本、范围、标题、引擎、入口、标签、策略、模型和摘录设置重新构建，核对产物。源文件、工具、策略、显示名或输出发生变化都可能触发差异。先查输入与工具清单，再决定更新哪一版输出。哈希只说明内容一致性。

| 选项 | 触发时的含义 |
| --- | --- |
| `--strict` | 退出 3。检测到解析跳过、诊断、链接遗漏、不确定模型或任一版本有未归层的跨文件调用。仅有孤立未归层文件不触发该门槛。 |
| `--fail-on new` | 需要 `--base`。退出 4 表示检测到可比版本中新出现的 `proven` 静态问题。 |
| `--fail-on all` | 退出 4 表示当前存在 `proven` 问题或模型反例。 |

正常构建成功默认返回 0，即使有发现。输入无效或核验失败会单独报错。严格模式先于问题门禁。静态 `proven` 表示指定分析范围和前提下的源码关系，例如取得某结果就会落入未处理出口。输入可达性、业务是否允许缺省行为仍需核对。`candidate`、未禁止的结构环和 PR 条件数量提示不作为确定性缺陷。先解决业务与架构风险，再权衡局部可读性。
