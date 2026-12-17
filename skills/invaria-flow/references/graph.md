# 为一个功能补齐业务图

先用[自动地图](atlas.md)定位入口与证据。涉及多次调用、跨模块补偿、等待、重试或回执时，用 `invaria-flow/1` 逐步描述已核对的业务含义。每张图只描述一个功能。多张图的角色、模块和触发关系见[项目图](project.md)。

## 从一个实例锁开始

以下示例可随独立复制的 Skill 使用。将 `$skill` 指向技能目录。先在隔离环境[安装固定的 Tree-sitter 语法包](universal.md)，后续命令使用该环境的 Python。在空白目录中建立 `stock` 子目录，把下列源码以 UTF-8、LF 和末尾一个换行符保存为 `stock/Stock.java`。静态分析无需 JDK。

```java
package store;

public class Stock {
    private int available;
    public Stock(int initial) { this.available = initial; }
    public synchronized boolean reserve(int units) {
        if (units <= 0) return false;
        if (units > available) return false;
        available -= units;
        return true;
    }
}
```

```sh
python -B -X utf8 "$skill/scripts/scan.py" stock --out stock-index
python -B -X utf8 "$skill/scripts/lookup.py" stock-index Stock.reserve --depth 1
```

先核对 `count=1`、`ambiguous=false` 和完整声明名。第 6 至 11 行的同步方法取得当前 `Stock` 实例的监视器，退出时释放。共享同一实例的调用在这段代码内串行。即使两个对象表示同一 SKU，它们也有不同的监视器。此例只操作内存，调用方和数据库没有因此获得额外保护。

把下列内容保存为 `reserve.flow.json`，放在 `stock` 目录外。这里的 `pin` 来自上述单文件的索引快照。若内容或换行不同，先核对实际文件和 `stock-index/manifest.json`，再使用对应的 `snapshot`。两个失败都返回 `false`，但原因与处理方式不同，图上分别呈现。

```json
{
  "schema": "invaria-flow/1",
  "id": "reserve",
  "title": "申请预留",
  "start": "units",
  "pin": "dc6f3862c1a35f6b1481e39b72795249a0b1d22278560f8303d39ac30795cfbc",
  "operations": {
    "reserve": {
      "role": "entity", "symbol": "store.Stock.reserve", "file": "Stock.java", "line": 6,
      "guards": [{"kind":"synchronized","scope":"method","monitor":"this","line":6,"end":11}]
    }
  },
  "nodes": [
    {"id":"units","kind":"decision","label":"核对数量","owner":"reserve",
     "refs":[{"file":"Stock.java","line":7,"match":"units <= 0"}]},
    {"id":"invalid","kind":"error","label":"申请数量无效","terminal":true,
     "refs":[{"file":"Stock.java","line":7,"match":"return false"}]},
    {"id":"enough","kind":"decision","label":"比较库存","owner":"reserve",
     "refs":[{"file":"Stock.java","line":8,"match":"units > available"}]},
    {"id":"short","kind":"error","label":"库存不足","terminal":true,
     "refs":[{"file":"Stock.java","line":8,"match":"return false"}]},
    {"id":"ok","kind":"result","label":"预留成功","terminal":true,
     "refs":[{"file":"Stock.java","line":9,"match":"available -= units"},
             {"file":"Stock.java","line":10,"match":"return true"}]}
  ],
  "edges": [
    {"id":"invalidUnits","from":"units","to":"invalid","when":"数量非正","signal":"units <= 0 → false","kind":"failure"},
    {"id":"validUnits","from":"units","to":"enough","when":"数量为正","signal":"units > 0"},
    {"id":"reject","from":"enough","to":"short","when":"需求超过余量","signal":"units > available → false","kind":"failure"},
    {"id":"accept","from":"enough","to":"ok","when":"余量足够","signal":"扣减申请数量 → true","kind":"success"}
  ],
  "scenarios": [
    {"id":"tooMany","walk":["units","enough","short"],"focus":"enough","illustration":true}
  ]
}
```

```sh
python -B -X utf8 "$skill/scripts/check_graph.py" reserve.flow.json --repo stock --index stock-index --mermaid reserve.mmd
```

预期有 5 个节点、4 条边、2 个分流点、3 个终点、1 个场景和 1 个已核对的操作。Mermaid 输出保留分支条件与信号。锁的取得和释放属于方法详情。重复校验时省略 `--mermaid`，或给出另一个新文件名。

## 约束与证据

- **版本**。使用完整 Git 提交号，或从 [scan.py](../scripts/scan.py) 的 `manifest.json` 取 `snapshot`。后者必须同时提供 `--repo` 与 `--index`，引用的文件都须在索引中。Git 模式要求待查仓库的 `HEAD` 和被引用的本地文件内容与提交相符。不要把 `analyze.py` 的产物当作 `--index`。
- **节点**。ID 以英文字母开头，后接字母、数字、下划线或短横线，最多 96 个字符。节点必须有 `kind`、`label` 和非空 `refs`。文件名是用正斜杠分隔的仓库相对路径。`line` 从 1 开始，`match` 是该行实际存在的短片段。多条引用可分别标注 `label`。可用 `summary` 和 `caption` 说明业务含义。
- **边与终点**。每条边给出 `from`、`to`、短条件 `when` 和代码信号 `signal`。同一起点的条件和目标分别唯一。`decision` 至少两条出边，不同处理可先分开再汇合。等待外部确认可以是本次请求的终点。所有无出边节点都标 `terminal:true`。节点排列、`rank` 和 `lane` 不表示执行先后。
- **回环**。标记返回先前步骤的边为 `kind:"loop"`，说明迭代推进与退出条件。去掉这些边后必须无环。每条回边要确实能返回，每个节点都必须从起点可达且可通往终点。缺少实现的分支记作分析发现，禁止为校验通过伪造出口。
- **场景**。`walk` 从 `start` 逐步走到终点。允许多次经过同一节点。记录每次访问位置及上下文，验证每对相邻步骤。可选的 `focus` 指向该序列中实际出现的节点，用于打开要解释的一步。分流路径专属的节点或边可标 `path`，场景必须给出相同的 `path`。汇合后仍需检查路径上下文。
- **实测**。示意使用 `illustration:true`。有独立运行证据时，用 `proof` 填对应的回执标识，不能同时标示意。图校验只检查这两类声明和路径结构。要核对同版本的运行顺序与状态变化，另用 [project_map.py](../scripts/project_map.py) 关联回执，保留真实运行范围。
- **归属**。`operations` 的键供节点 `owner` 引用。`role` 可以是 `entity`、`service`、`repository`、`function` 或 `unknown`。以 [lookup.py](../scripts/lookup.py) 的 `file`、完整 `symbol` 和声明行定位，不能仅靠方法名。类方法归属只说明声明位置，业务角色仍需核对。
- **保护**。按实际声明保留 `guards` 的 `kind`、`scope`、`end`，把索引中的 `sourceLine` 写入图中 `line`。范围可取 `method`、`block`、`call`、`statement`、`expression`。对 `synchronized` 显式写 `monitor`，例如实例方法的 `this`、静态方法的类对象或同步块中的具体表达式。不要把被调用实体的监视器抄到服务方法上。另行核对事务、异常、回滚和代理拦截。

单独运行 [check_graph.py](../scripts/check_graph.py) 只检查结构。`--repo` 加查源码、行号和版本。`--index` 还核查已索引文件的哈希、操作声明、所列保护范围、已填写的监视器和数据库索引完整性。检查通过仍需逐项核对条件完备性、遗漏的保护、动态派发、事务生命周期及测试和回执的真实性。

## Source excerpts and reading context

每张图回答一个问题。[完整小图](example/display.flow.json)附有[调用方](example/profile.py)和[自定义规则](example/labels.py)。[操作示例](indexing.md#独立示例)可以不依赖主应用运行。

## 图的结构

- 根上写 `schema: "invaria-flow/1"`、`id`、`title`、`start`、`pin`、`nodes`、`edges`。可用 `purpose` 说明用途，`boundary` 写前提与未覆盖范围，`focus` 指向最值得先看的节点。各类 ID 用英文字母开头，后接英文字母、数字、下划线或短横线，最长 96 个字符。
- `pin` 优先用完整 Git 提交号。对非 Git 或有改动的 Python 或 Java 文件，可用静态索引 `manifest.json` 的 `snapshot` 并传 `--index`。它只标识已扫描的文件。不要用无关的提交或快照代替本地版本。无法固定版本时，说明仅做结构检查，另列源码位置及本地差异。
- 每个节点写 `id`、`kind`、`label` 和至少一条 `refs`。用 `summary` 回答这个分支会发生什么。`entity` 标识动作归属或结果载体。阅读时临时组合的参数对象加 `virtual: true`，给出组成字段的来源。终点写 `terminal: true`。等待外部确认也可以是本次请求的终点。
- 每条边写 `id`、`from`、`to`、`when` 和 `signal`。前者条件用业务语言，后者保留原始信号。每个 `decision` 至少有两条出边，条件与目标各自唯一。两种失败若恢复动作不同，先分开描述再汇合。回边写 `kind: "loop"`，标明推进和退出条件。节点数组顺序和布局都不能替代边。
- 用 `scenarios[].walk` 从起始节点走到终点。允许重复经过同一节点。每条场景有独立 `id` 和清楚的 `label`。静态推演写 `illustration: true`，已有独立观测才用 `proof` 对应回执标识，二者选一。路径专属的边和节点标 `path`，场景给出相同值。优先覆盖会改变结论的边，说明未走到的分支。

## 从图到片段

旧图可仅用 `file`、`line`、`match`。新增片段用全图唯一的 `id`、准确的限定名 `symbol`、解释用途的 `why`。文件用相对路径和正斜杠，行号从 1 开始。`match` 写关键行内真实短串。`start`、`end` 为包含关键行的闭区间，省略时各自等于 `line`。每段最多 18 行，过长则拆为可独立核对的片段。在图中显示更少时，仍保留原文件入口。

摘自小图的调用点如下。

```json
{
  "id": "choose", "file": "profile.py", "symbol": "profile.display_name",
  "line": 6, "match": "label = clean(nickname)", "start": 4, "end": 11,
  "why": "这里决定三种结果。昵称和账号名是两个独立参数。",
  "deps": [
    {"to": "clean", "line": 6, "symbol": "clean", "why": "只填空格和填数字有何不同？"},
    {"to": "binding", "line": 6, "symbol": "clean", "why": "调用的是哪一个 clean？"}
  ]
}
```

- `refs[0]` 为默认片段。其他定义可放根数组 `context`，字段与片段相同。每个定义都应能从节点沿依赖到达。`deps[].to` 指向片段 ID，和业务边的节点 ID 分开。多处共用同一片段时指向同一个 ID。
- 每条依赖写 `why`，说明为何要追到这里。调用点可加 `line` 和 `symbol`，行号应在当前片段内，符号应出现在该行。仅用于对照的两段代码写清对照关系，不伪造调用位置。
- 外部边界用 `external` 替代 `to`，标出 `type` 为 `standard`、`library`、`service` 或 `dynamic`。例如 `{"external":"str.strip","type":"standard","why":"只去掉两端空白。"}`。保留多个可能的本地实现时，逐项解释其适用条件。
- 可选来源元数据有 `repo`（GitHub 的 owner/name）、`name`、`language`、`category` 和 `licenseFile`（仓库内相对路径）。导出可共享材料前核对署名、许可和敏感信息。只收录必要摘录。

## 一次核对一个问题

可选的根字段 `reading` 复用已绑定的片段，只回答一个影响主结论的问题。其他追问保留在图的节点与依赖路径中。下面的清单先看返回分支，再核对本仓函数和导入位置。

```json
{
  "reading": {
    "question": "昵称只有空格和昵称是整数 0，都会改用账号名吗？",
    "answer": "只有空格会改用账号名并返回 200。整数 0 在清理时触发格式错误，返回 400。",
    "note": "假设账号名是普通字符串。数字 0 和文本形式的 0 走不同分支。",
    "required": [
      {"ref": "choose", "lines": "6-9,11"},
      {"ref": "clean", "lines": "4-6"},
      {"ref": "binding"}
    ]
  }
}
```

- `question`、`answer` 是必填的非空文字，`note` 可补充适用条件。只使用示例中的字段。
- `required` 按阅读顺序列出必要片段。至少 1 项，32 项仅为格式上限。每项填写全图已有的不同 `ref`，可选 `lines` 为要高亮的原文件行号。省略时高亮整段。行号使用无前导零的正整数，闭区间用短横线，多个范围用英文逗号隔开，严格递增、不能重叠或越出片段。
- 选片时先遮住答案，检查能否仅凭题设和片段推出结果。数值要追到赋值或累加处，跨分支要看清跳过的范围，涉及多次动作时要核对状态何时写入、替换或重置。若缺少一项就要猜测，补片段或把该条件写入题设。

在技能目录完成[示例索引](indexing.md#独立示例)后，可用一条命令查看清单。

```sh
python -B scripts/context.py references/example/display.flow.json --repo references/example --index review-index --reading --lines 15
```

`--reading` 每次按顺序展示完整片段，`highlights` 只标出判定行。默认预算为 24 行，`--lines` 可选 1 至 400 行。下一段超出预算时，其余片段留在 `pending`。示例把预算改为 10 时，只展开 8 行的 `choose`。`reading.complete` 只表示清单已全部展开。需要反查时，用该项的 `reverseHint`（如 `--ref clean --reverse`）替换 `--reading`。位置选择、`--to` 和 `--depth` 也需另行查询。没有清单的旧图仍可直接按节点查找。

## 可选的方法声明校验

根上添加 `operations`，相应节点的 `owner` 只写其中的键。`role` 可选 `entity`、`service`、`repository`、`function` 或 `unknown`。用 `lookup.py` 的 `symbol`、`file` 和声明行 `line`。保护证据 `guards` 可为空，有记录时按静态结果的 `kind`、`scope`、`sourceLine` 和 `end` 绑定，图中把 `sourceLine` 记为 `line`。

```json
{"operations":{"display":{"role":"function","symbol":"profile.display_name","file":"profile.py","line":4,"guards":[]}}}
```

## 校验边界

`check_graph.py` 检查结构、片段引用和场景连通性。`--repo` 加查固定版本的文件、行与原文。`--index` 进一步核对索引文件与已绑定的声明和保护位置。未提供的证据不能推成已核实。导出 Mermaid 用 `--mermaid` 指定一个新文件。业务含义、分支完备性、动态派发、事务实际生效、模型与源码的一致性都要单独复核。
