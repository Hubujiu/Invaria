# 按需补充的证据

## 实体、字段与表

只有问题涉及落库、迁移或数据约束时才追到表。按实际读写建立“功能节点 → 操作 → 实体或声明父类 → 字段 → 列”及反查。区分接口校验、应用规则、ORM 声明、迁移和已有数据库快照。记录可空、长度、边界、不一致和数据版本。名称相似不足以确认映射。虚拟实体可只对应实参与形参，不补造表。

若用户提供本地只读结构材料，可单独运行以下命令。用实际文件替换输入名。只核对表结构时省略 `--orm`。SQLite 输入仅在选用此功能时需要相应 Python 支持。

```sh
python -B -X utf8 scripts/schema_index.py schema.json --orm orm.json --jobs 2 --output tables.json
```

需要与 Python 或 Java 索引合并时，给 `scan.py` 加 `--schema schema.json`，有映射再加 `--orm orm.json`。也可提供 `--cache` 指定独立缓存路径。已有结构快照的目录不能直接重用于纯源码索引。

只接受本地 SQLite 文件或结构 JSON、JSON.gz。SQLite 只读连接不读取业务行。遇到并发变更、WAL 状态不稳或锁冲突，需改用稳定的只读快照。声明中的长度不能直接当作数据库强制校验。

PostgreSQL、MySQL 或 SQLite 可提供单表结构查询回执，或 `{"engine":"postgres","pin":"…","tables":{"stock":{…}}}` 形式的目录。每份表结果需要 `truncated:false`、`columns` 以及相同键的 `rows` 对象数组。只接受下列字段，外键不存在也应保留对应列并填 null。

```text
invaria_engine table_name column_name column_type is_nullable max_length
is_primary is_unique referenced_table referenced_column
```

不接收连接配置、业务查询、密码或截断预览。专用回执不含完整的索引定义、复合键语义或检查表达式。限定同一引擎、查询版本和快照。下面给出显式 ORM 映射的格式。

```json
{
  "pin": "v1",
  "classes": {"Stock": {"file": "src/Stock.java"}},
  "entities": {
    "Stock": {"table":"stock", "fields":[{"name":"available","column":"available","owner":"Stock","line":5}]}
  }
}
```

核对结果中的 `tables[表].columns[列].modelFields`、`foreignKeys`、`referencedBy`、`warnings` 和未解析引用。表结构本身不能证明一次调用、事务或实际数据值。

## 现有测试与观测

需要时定位测试输入、断言和对应的节点或边。区分已有测试意图、静态检查配置、CI 记录和可复核的运行结果。记录版本、环境、时间及替身范围。配置或测试名无法证明测试通过。不要为解读仓库主动执行目标、连接现网、发消息或发起真实交易。

## 变更分析

先固定前后版本，沿声明和反向引用找受影响的节点。分别列出改变后的输入、选择条件、结果、副作用和可能影响。直接影响给出具体依据，动态候选注明需要复核的绑定。旧图和删除、新图和新增、局部逻辑变化可分别用红、绿、黄并配文字或符号。同一节点内部变化时并排看旧新条件和相关差异。新发现的问题若代码未改，保留原版本并补充反例与证据。
