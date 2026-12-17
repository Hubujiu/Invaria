# 静态取证与读码

小问题先用源码搜索和声明位置定位。需要生成图、核对来源或按需查看片段时，可用随附脚本。使用 Python 3.12 和标准库，不需要导入或执行目标项目。命令示例从技能目录起步，输出路径换成独立、可写的工作目录。安装目录只读时用脚本和输入的实际路径。

## 独立示例

只使用技能自带的两个 Python 源文件和[一张图](example/display.flow.json)。不需要 Git 仓库、目标应用、数据库、Java 或网络。首次试用按顺序运行。

```sh
python -B -X utf8 scripts/scan.py references/example --out review-index --jobs 1
python -B -X utf8 scripts/lookup.py review-index profile.display_name --depth 1
python -B -X utf8 scripts/check_graph.py references/example/display.flow.json --repo references/example --index review-index
python -B -X utf8 scripts/context.py references/example/display.flow.json --repo references/example --index review-index --node name
python -B -X utf8 scripts/context.py references/example/display.flow.json --repo references/example --index review-index --ref clean --reverse
python -B -X utf8 scripts/context.py references/example/display.flow.json --repo references/example --index review-index --reading --lines 15
```

预期扫描两份文件，找到从 `profile.display_name` 到 `labels.clean` 的调用候选，检查 4 个节点和 3 个结果。先看 `name` 的首段，再反查 `clean` 在哪些片段里用到。最后按题取回 15 行，依次核对返回分支 `choose`、清理规则 `clean` 和导入 `binding`。将最后一条的行数改成 10，只会展开第一段 8 行，其余两段列在 `pending`。

要同时看调用和直接依赖，可在第四条命令末尾加 `--depth 1 --lines 24`。导出流程图可在第三条末尾加 `--mermaid display.mmd`，目标路径需未被占用。

## 换成自己的项目

1. 先找到路由、命令、回调或公开函数，选一个能影响输出的条件。用实际输入、结果和证据写[图文件](graph.md)。脚本只检查和展示已绑定的语义。
2. 干净 Git 版本填写完整提交号，执行 `python -B scripts/check_graph.py review.flow.json --repo PATH_TO_REPO`。这种核对可用于任意支持读取的文本源码。无需安装目标语言的工具链。
3. 对 Python 和 Java，可把示例中的 `references/example` 换为源码根目录，`review-index` 换为本项目的新目录，`profile.display_name` 换成真实符号。查本地快照时在图中填 `manifest.json` 的 `snapshot`，同时传 `--repo` 和 `--index`。如果出现版本或原文不匹配，先核对源码变化，再决定如何更新节点和依据。
4. 用 `context.py` 从关键节点核对一个结论，反查项目自定义符号与结果的关联。若需要读者猜测实际调用者、取值或输出，回到原仓库补充依据。按[依赖取舍](context.md)选出关键片段，写进图的 `reading` 供再次查阅。

## 取回最少代码

`context.py` 的位置参数是图文件。选用一种来源，再选择一个入口。

- `--repo` 指向项目根目录，静态索引可另加 `--index`。已有配套的 `invaria-atlas/1` 摘录时，可改用 `--snapshot` 指向 JSON 文件，离线核对图与摘录的一致性。摘录只能反映导出时的内容，不能证明当前仓库未变化。
- 按位置查时，`--node ID` 从节点首段开始，`--ref ID` 直达片段，`--symbol NAME` 查精确符号，`--at FILE:LINE` 从行号查图。至多指定一个，未指定时取 `focus` 或 `start`。同名或多段同线时先看 `candidates`，再用 `--ref` 选择。
- 按题查时，`--reading` 依次取回图中指定的片段，可配 `--lines`。按位置查、`--to`、`--depth` 和 `--reverse` 需另行查询。每段附 `highlights` 和反查参数 `reverseHint`。`reading.complete` 只说明清单已全部展开。未提供清单的旧图仍可按位置查。
- 默认展开深度 0、行数预算 24。可用 `--depth` 调整到 0 至 8 层，用 `--lines` 调整到 1 至 400 行。预算装不下整个片段时检查 `pending`，避免把未展开当成没有实现。
- 知道起点和目标片段时可用 `--ref choose --to clean --lines 14`。它按片段行数找已标注依赖中的低成本路径，不保证沿途包含解释问题所需的全部证据。
- `--reverse` 沿已标注的依赖反查，保留通往业务节点的路径。结果仅覆盖这张图，并列比较和声明引用不能当成调用关系。

## 索引的适用范围

- Python 用语法树，Java 用词法分析，识别部分类型、注解和同步语句。候选唯一时仍要核对实际调用点。Java 同名同参数个数的重载需再查接收者和实参的静态类型，动态覆盖需查实例来源。
- C、C++、TypeScript 等可直接查声明、宏、构造器、注册表和已有构建配置，再绑定原文。缺少索引连边时，保留未扫描代码、动态分派或外部执行的可能。
- `scan.py` 支持重复的 `--include 'src/*'` 和 `--exclude '*/tests/*'`，按相对路径匹配。检查 `manifest.json` 的文件清单、告警与快照。文件超过 8 MiB 或无法解析时要标注缺口。索引可能含源码片段，按需脱敏。
- `lookup.py` 支持短名、完整限定名、精确 ID 或加 `--file`。检查 `count`、`ambiguous`、`warnings` 和 `truncated`。`--depth` 取 0 至 5，`--limit` 取 1 至 200。需要另存时使用 `--output` 加新文件名。`sources.jsonl.gz` 每行记录一份源码，完整消费 `scan.records(Path(out))` 可核对摘要。
- `--jobs` 取 1 至 32。提供 `--cache` 时按内容和分析器版本复用。不要让多个任务同时写同一输出目录。源码、分析器或扫描范围变化后重新索引。表结构相关选项单列在[可选分析](extensions.md)。
