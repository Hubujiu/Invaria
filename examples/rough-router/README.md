# 派送与队列

同一种遗漏出现在两种语言。打开 [功能与模块](../../atlas.html?project=router#map) 看调用关系，再到 [问题](../../atlas.html?project=router#findings) 检查来源和去向。

| 入口 | 来源 | 漏接的结果 | 实际返回 |
| --- | --- | --- | --- |
| [load_today](route.py) | [destination](rules.py) | 缺少标签时的 `RELABEL` | Python 隐式返回 `None` |
| [consume](worker.js) | [next](queue.js) | 队列忙时的 `DEFER` | JavaScript 隐式返回 `undefined` |

还有一些看起来相似、判断却不同的调用。固定输入可排除其他结果，显式兜底已经接住剩余值，同名参数会遮蔽导入的函数。最后一种需要保留不确定性，不能强行连到同名定义。

从 Invaria 根目录运行。需先按[原生解析器说明](../../skills/invaria-flow/references/native-facts.md) 配好 Node 和 TypeScript。

```sh
python -B -X utf8 skills/invaria-flow/scripts/analyze.py examples/rough-router --engine native --out output/router
python -B -X utf8 skills/invaria-flow/scripts/analyze.py examples/rough-router --engine native --verify output/router
```

这个样例最初用于独立挑战，暴露了固定输入的误报。修正后纳入[回归评测](../../model/atlas-benchmark.md)，不再作为未知样本。
