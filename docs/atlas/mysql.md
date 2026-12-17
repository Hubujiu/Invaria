# MySQL 分页为什么会多取几行

[打开分页图](../../index.html#atlas/mysql/skip) · [首次读取](../../index.html#atlas/mysql/skip/firstRead) · [跳行失败的返回码](../../index.html#atlas/mysql/skip/firstRead~advance~contract) · [图数据](../../examples/atlas/mysql.flow.json)

假设按固定顺序能产生 8 行结果，查询指定 `LIMIT 2 OFFSET 3`。**普通分页先跳过 3 行，再交出第 4、5 行。** 上层继续索取时，分页迭代器可以就此结束。这 5 行是子迭代器成功交给它的行。底层为了排序、过滤或联接读了多少记录，无法从这里推出。

| 输入 | 交出的结果 | 为什么 |
| --- | --- | --- |
| 下游仅 2 行 | 空页 | 跳行途中已读到末尾。 |
| 下游 4 行 | 第 4 行 | 跳完 3 行后只剩 1 行。 |
| 下游 8 行 | 第 4、5 行 | 分页上限包含跳过的行。普通模式下，不再索取第 6 行。 |
| 下游 8 行，另要求计算总行数 | 仍是第 4、5 行 | 其余 3 行只参与计数。 |
| 跳前 3 行时发生读取错误 | 错误上交 | 数据结束与读取失败用不同信号表示。 |

以上按 [MySQL 8.4.4 的固定提交](https://github.com/mysql/mysql-server/tree/500c3117e6f638043c4fea8aacf17d63a8d07de6) 静态推演。讨论简单 SELECT、分页位于根迭代器、初始化及传输成功、未取消查询的情形。排除标量子查询的额外单行限制和其他执行计划。没有启动 MySQL，也没有执行 SQL 或测试。

## 注释写在初始化里，跳行实际发生在哪里

[头文件的类注释](https://github.com/mysql/mysql-server/blob/500c3117e6f638043c4fea8aacf17d63a8d07de6/sql/iterators/composite_iterators.h#L105-L109)把跳行放在 `Init`。对照以下四个片段可核实这个版本的行为。

| 检查点 | 可以确认的事实 |
| --- | --- |
| [首次读取条件](https://github.com/mysql/mysql-server/blob/500c3117e6f638043c4fea8aacf17d63a8d07de6/sql/iterators/composite_iterators.cc#L130-L136) | 计数达到上限时，还需先看有没有待处理的偏移量。 |
| [初始化状态](https://github.com/mysql/mysql-server/blob/500c3117e6f638043c4fea8aacf17d63a8d07de6/sql/iterators/composite_iterators.cc#L116-L128) | 正偏移量下，初始化先把计数暂设为上限，打开待跳行标记。 |
| [跳行循环](https://github.com/mysql/mysql-server/blob/500c3117e6f638043c4fea8aacf17d63a8d07de6/sql/iterators/composite_iterators.cc#L144-L150) | 逐行取数在首次 `Read` 内完成。遇到非零状态就直接交回。 |
| [下游读取契约](https://github.com/mysql/mysql-server/blob/500c3117e6f638043c4fea8aacf17d63a8d07de6/sql/iterators/row_iterator.h#L104-L116) | 0 表示当前行可用，−1 表示数据结束，1 表示失败。行数据另存于缓冲区。 |

这四段共 35 行，覆盖 20 行判定依据。两段读取代码之间的[第 137 至 143 行](https://github.com/mysql/mysql-server/blob/500c3117e6f638043c4fea8aacf17d63a8d07de6/sql/iterators/composite_iterators.cc#L137-L143)仅有关于批处理时机的注释，没有省略其他判断。首次读取途中遇错，执行器还会[检查线程错误状态](https://github.com/mysql/mysql-server/blob/500c3117e6f638043c4fea8aacf17d63a8d07de6/sql/sql_union.cc#L1771-L1784)。这是从局部返回值继续追到查询结果所需的下一段。

## 上限和例外

不溢出且查询成功时，令输入行数为 n，偏移量为 d，页大小为 p。输出行数为 `min(p, max(n − d, 0))`。普通分页成功取到的下游结果行数为 `min(n, d + p)`。提前耗尽时，探测结尾的那次调用没有交出数据行。此公式计算行数，不能代替调用次数。

- [查询表达式](https://github.com/mysql/mysql-server/blob/500c3117e6f638043c4fea8aacf17d63a8d07de6/sql/sql_lex.cc#L3867-L3877)把偏移量加到页大小上，遇到整数溢出另走无上限标记。跳行成功后，[迭代器](https://github.com/mysql/mysql-server/blob/500c3117e6f638043c4fea8aacf17d63a8d07de6/sql/iterators/composite_iterators.cc#L151-L162)将计数改回已跳过的行数，再检查上限。
- [额外计数](https://github.com/mysql/mysql-server/blob/500c3117e6f638043c4fea8aacf17d63a8d07de6/sql/iterators/composite_iterators.cc#L165-L171)启用时，剩余部分的读取失败与结束都会让循环停下，分页迭代器交回 −1。线程另有错误状态时，上层仍会报告失败。这个分支和前述跳行循环的返回规则不同。旧参数 [SQL_CALC_FOUND_ROWS](https://github.com/mysql/mysql-server/blob/500c3117e6f638043c4fea8aacf17d63a8d07de6/sql/sql_yacc.yy#L17366-L17371)会触发弃用警告。
- 可继续查[执行计划如何把参数交给分页迭代器](https://github.com/mysql/mysql-server/blob/500c3117e6f638043c4fea8aacf17d63a8d07de6/sql/join_optimizer/access_path.cc#L1051-L1068)。`m_source` 的具体类型由子计划决定。没有选择子计划时，读到接口的返回契约已经足以解释此题。

## 来源复核

[离线摘录](../../vendor/atlas/mysql.json)包含固定提交的文件摘要及[上游许可](https://github.com/mysql/mysql-server/blob/500c3117e6f638043c4fea8aacf17d63a8d07de6/LICENSE)。源码版权归 Oracle 及其关联公司和各文件列明的作者，MySQL Community 按 GPLv2 及上游附加许可发布。若在仓库根目录重新核对，可用只取相关文件的 Git 检出。

```sh
git clone --filter=blob:none --depth=1 --no-checkout --single-branch --branch=mysql-8.4.4 https://github.com/mysql/mysql-server.git output/mysql-8.4.4
git -C output/mysql-8.4.4 sparse-checkout set --no-cone '/LICENSE' '/sql/iterators/*' '/sql/join_optimizer/access_path.*' '/sql/sql_executor.cc' '/sql/sql_union.cc' '/sql/sql_lex.cc' '/sql/sql_optimizer.cc' '/sql/sql_yacc.yy' '/sql/parse_tree_nodes.cc' '/sql/query_result.cc' '/mysql-test/t/limit.test'
git -C output/mysql-8.4.4 checkout --detach 500c3117e6f638043c4fea8aacf17d63a8d07de6
node scripts/atlas.mjs --check mysql output/mysql-8.4.4
node scripts/atlas-evaluation.mjs --graph mysql --repo mysql=output/mysql-8.4.4
```
