# 运行索引

使用 Python 3.12。仅扫描 Python 和只读数据库时，标准库即可。选中 Java 文件时，先在隔离环境[安装 Tree-sitter](universal.md)。Java 索引使用固定版本的 `tree-sitter` 和 `tree-sitter-java`，无需 JDK。下面从包含 `skills/invaria-flow` 的项目根目录开始。已安装时把 `$skill` 改成实际技能目录。`$repo` 指向待查的仓库。给每个项目一个独立、可信的本地输出目录和缓存目录。示例采用 PowerShell。其他终端直接传同样的脚本参数即可。

```powershell
$skill = "skills/invaria-flow"
$repo = "output/sources/saleor"
$out = "output/flow/saleor"
$cache = "output/flow-cache/saleor"
python -B -X utf8 "$skill/scripts/scan.py" $repo --out $out --cache $cache --jobs 6 --schema vendor/saleor-postgres.json.gz --orm vendor/saleor-entities.json.gz
python -B -X utf8 "$skill/scripts/lookup.py" $out saleor.warehouse.management.allocate_stocks --depth 1 --limit 30
```

没有数据库输入时去掉 `--schema` 和 `--orm`。只分析几个模块时可重复 `--include 'src/*'` 和 `--exclude '*/tests/*'`，按相对路径匹配。局部扫描找不到的调用点标作未检查。索引优先用完整快照。查 Java 时可直接传 `Stock.reserve`、完整包名、`--file src/Stock.java` 或返回的精确 ID。需要落盘时给 `lookup.py` 增加 `--output` 和新文件名。

## 识别结果与边界

- `manifest.json` 包含文件哈希、分析器版本、统计、目录完整性和告警。`snapshot` 只标识本次扫描的源文件集合。数据库使用单独的哈希。解析告警、超出 8 MiB 的文件、未扫描目录均影响结论。
- `sources.jsonl.gz` 每行是一个文件的声明、调用候选、条件、出口和保护范围。可从脚本目录导入 `scan.records(Path(out))` 逐行处理，完整消费迭代器以验证摘要。`lookup.py` 会校验索引，限制邻域的深度和数量。检查 `count`、`ambiguous`、`warnings` 和 `truncated`。同名或重载时不任意挑一个。查到的调用连线是静态候选。
- Python 用 AST。Java 从 [Tree-sitter 语法树](../scripts/syntax_tree.py)读取声明、类型和调用，再核对[同步范围、事务注解和原子操作](../scripts/java_index.py)。读取旧索引前会验证分析器与依赖清单，迁移后请对原仓库重新运行扫描命令。项目源码未被执行。动态派发、生成代码、框架配置和 SQL 运行效果需要另外核实。
- 遇到损坏的 Java 重载，先查告警里的源行。若被跳过的方法也可能接收本次调用，查找器不会把剩下的方法当成唯一目标。可变参数按最少实参数量保留候选。两个候选里只有一个带锁，也不能推断实际执行一定持锁。
- `--jobs` 在 1 到 32 之间。代码按文件分批，多进程有界并行，表结构在独立任务中分批读取。`--jobs 1` 适合做串行对照。缓存按内容和分析器版本失效。显式提供 `--cache` 且复用 `--out` 时，会先核验各源文件及压缩流内容，未改动就复用整个源码索引。数据库仍独立核验。分析器更新或源文件变动时重新扫描，不能混用新旧结果。不同任务不要同时写同一个 `--out`。
- 对照性能时固定项目、数据库、机器和解析器，分别报告无缓存、首次建缓存、复扫。以输出哈希一致为前提。区分全流程、单独的表结构读取和文件解析。小库并行开销可能高于收益。

## 单独分析数据库

```powershell
python -B -X utf8 "$skill/scripts/schema_index.py" vendor/saleor-demo.sqlite --orm vendor/saleor-entities.json.gz --jobs 4 --cache "$cache/tables" --output output/tables.json
```

只接受本地 SQLite 数据库或专用的表结构 JSON / JSON.gz，输出目录需可写。对 SQLite 使用只读连接，不读取业务行。运行中结构变化、WAL 状态不稳或快照有冲突时，用稳定的只读快照重试。不能从 SQLite 声明长度推导数据库强制校验。

对于 PostgreSQL、MySQL 或 SQLite 的 Workbench 结果，可传单表结构查询回执，或 `{"engine":"postgres","pin":"…","tables":{"stock":{…}}}` 形式的目录。每份表结果需要 `truncated:false`、`columns` 以及相同键的 `rows` 对象数组。即使没有外键，也要保留相应列并填 null。只接受以下十个字段。

```text
invaria_engine table_name column_name column_type is_nullable max_length
is_primary is_unique referenced_table referenced_column
```

不接收连接配置、业务查询、密码或截断预览。专用回执不含完整的索引定义、复合键语义或检查表达式，报告未核实。限定同一引擎、查询版本和快照。仅有表名相似性不能确认 ORM 关系。可选的 `--orm` 接收显式映射，例如

```json
{
  "pin": "v1",
  "classes": {"Stock": {"file": "src/Stock.java"}},
  "entities": {
    "Stock": {"table":"stock", "fields":[{"name":"available","column":"available","owner":"Stock","line":5}]}
  }
}
```

检查 `schema.json` 中的 `tables[表].columns[列].modelFields`、`foreignKeys`、`referencedBy`、`warnings` 和未解析引用数量。表结构无法证实某个方法被调用、在哪个事务中运行或具体的业务值。
