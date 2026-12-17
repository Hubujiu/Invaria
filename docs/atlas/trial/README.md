# Cover Atelier 两次独立静态解读的原始材料

[解读与评分](../cover.md) · [整理后的业务图](../../../examples/atlas/cover.flow.json) · [固定项目版本](https://github.com/Hubujiu/cover-atelier/tree/fc3b12b3a944f45b5a1d19963e29307d95b120fb)

两名未参与此图设计的智能体分别使用一份技能。每名只获准读取分配的技能、本地固定版本与自己的输出目录，不阅读其他结果和 Invaria 工程，禁止网络请求、执行目标项目或修改目标仓库。两个任务除技能和输出目录外，要求相同。

> Cover Atelier 导出 AVIF 时，显示 58% 是否代表文件已经生成？此时点取消会发生什么，何时还会下载、界面会怎么显示？其他格式也有相同的取消入口吗？
>
> 给不愿读代码的人和希望核对自写实现的人各自足够且精简的信息。按所给技能完成并验证一张可复用的 `invaria-flow/1` 业务图和简短中文说明，保留静态证据、假设与边界。

| 技能版本 | 交付原文 | 原始业务图 | 技能文件指纹 |
| --- | --- | --- | --- |
| 基线，Invaria 提交 `9c2296a42122e64f425774754f14245347d13d57` | [说明 A](study1/README.txt) | [图 A](study1/cover.flow.json) | [10 个文件](baseline.sha256) |
| 调整后的试用快照 | [说明 B](study2/README.txt) | [图 B](study2/cover.flow.json) | [17 个文件](revised.sha256) |

两份说明仅将文件后缀从 `.md` 改为 `.txt`，原文字节不变。说明内 `../target` 指本机取出的 Cover Atelier 仓库，`../baseline` 与 `../revised` 指当时各自使用的技能目录。本档案只保留指纹和产物。两份技能、上游工作树和运行环境均未打入本目录。摘录原文的许可见[快照内的 LICENSE](../../../vendor/atlas/cover.json)及[固定提交的 MIT 许可](https://github.com/Hubujiu/cover-atelier/blob/fc3b12b3a944f45b5a1d19963e29307d95b120fb/LICENSE)。

## 复核

在本目录用 `sha256sum -c SHA256SUMS` 核对六份原始材料。若另外取得试用当日的两份技能，分别置于当前目录的 `baseline/` 与 `revised/`，可再执行 `sha256sum -c baseline.sha256`、`sha256sum -c revised.sha256`。后续版本可继续演进，指纹不同时应视为不同输入。

以下 Python 命令在本目录直接读取 JSON，无需原仓库。锚点按文件、行号去重。业务场景若只在文字上有差异，节点序列按相同路径计算。

```sh
python3 -B - <<'PY'
import json
from pathlib import Path

for folder in ("study1", "study2"):
    g = json.loads((Path(folder) / "cover.flow.json").read_text(encoding="utf-8"))
    nodes = g["nodes"]
    walks = [tuple(s["walk"]) for s in g["scenarios"]]
    visits = {(a, b) for w in walks for a, b in zip(w, w[1:])}
    assert visits == {(e["from"], e["to"]) for e in g["edges"]}
    refs = [r for n in nodes for r in n["refs"]]
    entries = refs + g.get("context", [])
    deps = [d for r in entries for d in r.get("deps", [])]
    anchors = entries + list(g.get("operations", {}).values())
    positions = {(r["file"], r["line"]) for r in anchors}
    print(folder, len(nodes), len(g["edges"]), sum(bool(n.get("terminal")) for n in nodes),
          len(walks), len(set(walks)), len(anchors), len(positions),
          sum("to" in d for d in deps), sum("external" in d for d in deps))
    print([(s["id"], len(s["walk"])) for s in g["scenarios"]])
PY
```

第一行数字依次为节点、边、终点、场景、不同节点序列、锚点、不同锚点位置、本地依赖、外部边界。两次产出分别为 `33 49 2 19 19 208 153 0 0` 与 `9 15 4 12 11 33 33 53 5`。第二行列各条路径的节点数。两图的场景均走遍自己声明的边，这项检查只涉及图中表示的范围。

每张原始图已用对应的校验脚本和固定提交核对。使用当前版本的技能也可核对结构与原文锚点。将 `SKILL` 和 `REPO` 设为技能目录和固定提交的本地工作树，然后在本目录运行。

```sh
python3 -B "$SKILL/scripts/check_graph.py" study1/cover.flow.json --repo "$REPO"
python3 -B "$SKILL/scripts/check_graph.py" study2/cover.flow.json --repo "$REPO"
```

校验器不推断 TypeScript 的实际调用目标。两次解读各一份，差异也可能受个体选择影响。这里没有测量真人操作耗时、理解速度或正确率。

## 附录

[后续独立试读](follow-up.md)另查默认读码清单能否先呈现关键判断，原题与 A/B 评分不变。
