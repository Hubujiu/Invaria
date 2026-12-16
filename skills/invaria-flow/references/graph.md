# 业务图协议 invaria-flow/1

以源文件相对路径和行号为锚点。每张图只描述一个功能，复用同一节点表示同一业务状态。保留原始业务信号和分流上下文。下面是假设函数在第 1 行声明，第 2 行失败，第 3 行成功的最小结构示例。把 `pin` 和引用替换为真实值。

```json
{
  "schema":"invaria-flow/1", "id":"reservation", "title":"请求预留", "start":"reserve",
  "pin":"0000000000000000000000000000000000000000",
  "nodes":[
    {"id":"reserve","kind":"decision","label":"申请预留","refs":[{"file":"stock.py","line":1,"match":"def reserve"}]},
    {"id":"short","kind":"error","label":"可用量不足","terminal":true,"refs":[{"file":"stock.py","line":2,"match":"return False"}]},
    {"id":"ok","kind":"result","label":"预留成功","terminal":true,"refs":[{"file":"stock.py","line":3,"match":"return True"}]}
  ],
  "edges":[
    {"id":"reserve-short","from":"reserve","to":"short","when":"需求超过余量","signal":"reserve 返回 False","kind":"failure"},
    {"id":"reserve-ok","from":"reserve","to":"ok","when":"可以满足","signal":"reserve 返回 True","kind":"success"}
  ],
  "scenarios":[{"id":"insufficient","walk":["reserve","short"],"illustration":true}]
}
```

- `pin` 取真实的完整 Git 提交号。非 Git 或有本地改动时使用 `manifest.json` 的 `snapshot`，同时传 `--index`。相对路径用正斜杠，`line` 从 1 开始，`match` 是该行真实的短片段。节点可带 `summary`、`caption` 和多条 `refs`，引用可带 `label`。ID 以英文字母开头，后接字母、数字、下划线或短横线，最长 96 个字符。
- 每个终点写 `terminal:true`。等待外部确认可以作为本次请求的终点。`decision` 至少两条出边，条件与目标分别唯一。失败与成功最后汇合时先经过独立节点。回边写 `kind:"loop"`，给出继续和退出条件。节点顺序、`rank` 和 `lane` 均不表示业务先后。
- `scenarios[].walk` 按实际经过顺序记录，允许同一节点出现多次。每次演示写 `illustration:true`，有独立的真实证据时用 `proof` 指向回执标识，二者选一。路径专属的节点和边标 `path`，相应场景给出同值的 `path`。有不同进入方式的汇合点要复核后续走向。
- 要检查方法声明的归属，可以在根上添加 `operations`，相应节点的 `owner` 只写其中的键。`role` 可选 `entity`、`service`、`repository`、`function` 或 `unknown`。用 `lookup.py` 的 `symbol`、`file` 和声明行 `line`。`guards` 可为空，直接按静态结果的 `kind`、`scope`、`sourceLine` 和 `end` 绑定，图中把 `sourceLine` 记为 `line`。例如

```json
{"operations":{"reserve":{"role":"entity","symbol":"store.Stock.reserve","file":"src/Stock.java","line":9,
  "guards":[{"kind":"synchronized","scope":"method","line":9,"end":13}]}}}
```

校验时使用独立输出文件。`--repo` 核对实际文件、行、片段和版本。`--index` 还核对已索引文件、操作归属位置、声明的保护和数据库索引完整性。没有这两个参数时只做结构检查。生成 Mermaid 时保持标签为文本，保留信号，回环用虚线。

```powershell
python -B -X utf8 "$skill/scripts/check_graph.py" checkout.flow.json --repo $repo --index $out --mermaid checkout.mmd
```

程序会拒绝重复 ID、悬空边、无出口分支、未标记的环、走不通的场景和已失效的锚点。结构通过仍需人工核对业务条件是否完备、角色语义、动态拦截、实际事务生命周期、回执来源和运行结果。
