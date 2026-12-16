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
