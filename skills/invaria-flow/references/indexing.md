# 静态取证与读码

使用 Python 3.12。仅扫描 Python 和只读数据库时，标准库即可。选中 Java 文件时，先在隔离环境[安装 Tree-sitter](universal.md)。Java 索引使用固定版本的 `tree-sitter` 和 `tree-sitter-java`，无需 JDK。下面从包含 `skills/invaria-flow` 的项目根目录开始。已安装时把 `$skill` 改成实际技能目录。`$repo` 指向待查的仓库。给每个项目一个独立、可信的本地输出目录和缓存目录。示例采用 PowerShell。其他终端直接传同样的脚本参数即可。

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

- `manifest.json` 包含文件哈希、分析器版本、统计、目录完整性和告警。`snapshot` 只标识本次扫描的源文件集合。数据库使用单独的哈希。解析告警、超出 8 MiB 的文件、未扫描目录均影响结论。
- `sources.jsonl.gz` 每行是一个文件的声明、调用候选、条件、出口和保护范围。可从脚本目录导入 `scan.records(Path(out))` 逐行处理，完整消费迭代器以验证摘要。`lookup.py` 会校验索引，限制邻域的深度和数量。检查 `count`、`ambiguous`、`warnings` 和 `truncated`。同名或重载时不任意挑一个。查到的调用连线是静态候选。
- Python 用 AST。Java 从 [Tree-sitter 语法树](../scripts/syntax_tree.py)读取声明、类型和调用，再核对[同步范围、事务注解和原子操作](../scripts/java_index.py)。读取旧索引前会验证分析器与依赖清单，迁移后请对原仓库重新运行扫描命令。项目源码未被执行。动态派发、生成代码、框架配置和 SQL 运行效果需要另外核实。
- 遇到损坏的 Java 重载，先查告警里的源行。若被跳过的方法也可能接收本次调用，查找器不会把剩下的方法当成唯一目标。可变参数按最少实参数量保留候选。两个候选里只有一个带锁，也不能推断实际执行一定持锁。
- `--jobs` 在 1 到 32 之间。代码按文件分批，多进程有界并行，表结构在独立任务中分批读取。`--jobs 1` 适合做串行对照。缓存按内容和分析器版本失效。显式提供 `--cache` 且复用 `--out` 时，会先核验各源文件及压缩流内容，未改动就复用整个源码索引。数据库仍独立核验。分析器更新或源文件变动时重新扫描，不能混用新旧结果。不同任务不要同时写同一个 `--out`。
- 对照性能时固定项目、数据库、机器和解析器，分别报告无缓存、首次建缓存、复扫。以输出哈希一致为前提。区分全流程、单独的表结构读取和文件解析。小库并行开销可能高于收益。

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
