# 版本固定后的首次预测

本组专门检查已冻结的分析器在新项目中的输入归因。独立于[四批回归](../../../generalization.md)。选择不同语言中同一个问题，入口通过直接操作或局部助手访问既有容器的一个具名存储。只考察[计划](plan.json)所列字段及其直接承载的数据，不给计数器、其他字段或其他调用者的实参记分。预先知道库的常见用途，不能保证分析会话在训练时从未见过这些代码。

1. 先锁定引擎与命题，再取得每个上游默认分支首次成功抓取的固定提交。每项目仅使用所列生产文件，不运行其程序。缺失记录保留并说明，不能替换仓库。取[共享枚举器](../../../../compiler/test/generalization/unseen/enumerate.mjs)识别的全部所选类型入口。只认精确字段在原文件的声明位置或首个初始化处。缺少入口、声明或解析结果仍保留原分母。
2. 读取既有元素、查询键、检查首指针是否为空、遍历和查询集合长度算读。仅访问计数器、索引或取得容器以便直接写入不算读。赋值、元素增删改、清空和替换内容算写。仅在新接收者上建立空存储单计初始化。对象字段的引用赋值只计该字段，逐对象的其他字段不能借用其身份。外部回调的未知副作用不纳入。仅构造未消费的迭代器不能算作已执行主体。
3. 两个隔离会话各自只读计划、选取的源码和入口。逐个判断读写并给出行号。任一方无法判断则留为未知。两方确定意见不同记作分歧。采用[既有计数器](../../../../compiler/test/generalization/outcomes.mjs)分别报告静态、候选、未覆盖、错误完整排除、错误静态确认及多报候选。条件消费另列，不替代主结果。
4. 使用现有预测和声明导出命令，固定预测与元数据后再打开两份意见。只比较来源匹配的声明，不使用拼写模糊匹配。所有变化仅可作为回归另报。本次验证不改分析器、审批规则、评分阈值或原四批清单。两份意见用于评估，均不写入项目的裁决库，仍待独立人工复核。

## 固定顺序与复核

| 步骤 | 本地提交 | 可检查的文件 |
| --- | --- | --- |
| 引擎冻结 | `6f025f1` | [计划中的完整提交与输入指纹](plan.json) |
| 选择项目和规则 | `83dd276` | [计划](plan.json)和本文开头的计分规则 |
| 固定 4 个来源及全部 47 个入口 | `51e2a1b` | [4 个版本与文件摘要](projects.json)、[入口清单](sites.json) |
| 封存首次预测 | `289bba2` | [预测及路径](predictions.json)、[声明地址](metadata.json) |
| 汇入已隔离的两份意见 | `9a3047e` | [意见 A](vote-A.json)、[意见 B](vote-B.json) |

两路判断在预测阶段并行进行，未向任一方提供引擎输出或另一方的判断。预测封存后才把意见引入评测。每位分析者提供字段声明行、入口位置、末端操作行和理由。独立复算核对了全部 94 个方向及源文件中的声明位置。没有调用外部模型 API 或人工批准。

## 结果

[逐项打开离线报告](report.html)可按仓库、入口、方向和证据强度筛选。点击行号才会访问上游托管页面。若当前阅读器限制了 HTML 脚本，可直接查阅本文和两份原始意见。

所有入口和字段都能定位，没有解析失败。表中各列依次给出静态确认、额外的候选命中和已知正例中的未覆盖项。四项同时有静态与候选见证，只计一次静态。逐项结果及命中的实际路径见[计分明细](counts.json)。

| 仓库及字段 | 入口 | 读 | 写 | 负例读 / 写 |
| --- | ---: | ---: | ---: | ---: |
| [golang-lru](https://github.com/hashicorp/golang-lru/blob/2bb29091a6c341aba625d23fea354c4fbaef5d6f/simplelru/lru.go#L19) 的 `items` | 13 | 6 / 0 / 0 | 2 / 3 / 0 | 7 / 8 |
| [commons-collections](https://github.com/apache/commons-collections/blob/6222b1249370c1d808dd2729cd6c50732d6f0b5c/src/main/java/org/apache/commons/collections4/queue/CircularFifoQueue.java#L61) 的 `elements` | 17 | 4 / 4 / 2 | 2 / 2 / 2 | 7 / 9 |
| [yocto-queue](https://github.com/sindresorhus/yocto-queue/blob/72a8fa96a9d389765cdf2bb9c6daba8302fc375d/index.js#L16) 的 `#head` | 8 | 3 / 0 / 0 | 3 / 0 / 0 | 5 / 4 |
| [cachelib](https://github.com/pallets-eco/cachelib/blob/1c4089c370cda818ac75d1d0e674b88e605b5200/src/cachelib/simple.py#L42) 的 `_cache` | 9 | 0 / 5 / 1 | 0 / 4 / 0 | 1 / 2 |
| 合计 | 47 | 13 / 9 / 3 | 7 / 9 / 2 | 20 / 23 |

读覆盖 22/25，写覆盖 16/18。43 个已知负例均无错误静态确认或额外候选。只有 6 个读和 7 个写达到完整排除，另 30 个仍然开放。5 个未覆盖正例都保留开放位置，错误完整排除为 0。另有 4 处写属于初始化，其中一处也出现候选。缺少基类实现，`inc` 和 `dec` 的读写各留两项未知。两份判断在这些分类中没有分歧。生成器入口在消费后另有 2 个读、1 个写的条件见证。

5 项未覆盖分布在 4 个入口。无参构造器与集合构造器转交给容量构造器，均未识别读取数组长度。集合构造器还通过继承的批量添加进入写入点。批量填充对实参数组的写入也未捕获。最后一个入口删除键并使用被删除的值判断是否命中，只识别到可能写入。这些情况分别要求辨别跨调用的实际接收者、库对操作数的影响、同一次操作的多个效果。

本次只检验每种容器的一项状态。单个工厂返回值的枚举规则不选取 Go 同时返回指针和错误的 `NewLRU`，也不增加继承而未重新声明的入口。入口命中并不保证所有分支和末端操作都已识别。不可用此小样本估算完整项目的错误率。

## 复现

在仓库根目录安装依赖后执行。第一组命令只核对归档，不取上游文件。

```sh
D=docs/gate/evidence/release-holdout
(cd "$D" && sha256sum -c SHA256SUMS)
node "$D/recount.mjs" | cmp "$D/counts.json" -
```

第二组使用空目录重新获取四个固定 Git 对象并重建报告输入。要重建这次首测，请用与计划相同的引擎输入，保留这组已封存的清单。较新引擎的输出须另存。

```sh
D=docs/gate/evidence/release-holdout
T=$(mktemp -d)
node "$D/recount.mjs" --root "$T/sources" --fetch > "$T/counts.json"
cmp "$D/counts.json" "$T/counts.json"
node compiler/test/generalization/predict.mjs --resourcesOnly --root "$T/sources" --data "$D" --deferred --operations --out "$T/predictions.json" --dump "$T/facts"
node compiler/test/generalization/metadata.mjs --resourcesOnly --root "$T/sources" --data "$D" --predictions "$T/predictions.json" --dump "$T/facts" --out "$T/metadata.json"
cmp "$D/predictions.json" "$T/predictions.json"
cmp "$D/metadata.json" "$T/metadata.json"
```
