# Saleor 数据库写入复核基准

用这组样本检查两个问题。给定一个具体调用，它是否可能改变数据库中的业务记录？如果会，哪些模型可能被写入？另按同一份标注中的 `externalWrites` 核对已知的文件写入。

[P1 写入实验](saleor-ai.md)给出这组样本的静态判断、两路独立意见、写入候选、模拟批准及依据变更结果。

## 如何保持盲审

1. 固定 [Saleor 提交 b53cd68](https://github.com/saleor/saleor/tree/b53cd6818e1bfa31037f27285a248bd89aa1dd06)。从原始 `CROSS_BOUNDARY`、`may-write` 清单提取全部 223 个位置，涉及 84 个调用源文件。保留疑点 ID、文件、行列、包围符号、方法和原始表达式，去掉旧分析器推断的目标。
2. 审核时只查固定版本的源码、模型导入、变量赋值、自定义方法及其下游实现。Django 使用该提交 `uv.lock` 指定的 5.2.20。已核对 wheel 的 SHA-256，并直接阅读框架实现。未启动应用、导入业务模块、连接数据库或发送任务。
3. 在读取待测预测前冻结独立参考数据。生成预测的人或工具只应接收[原始位置](../compiler/test/saleor/may-write-sites.json)和上游业务源码。先保存预测文件及其摘要，再由独立评分方读取[复核记录](../compiler/test/saleor/may-write-review.json)。避免把参考标签、统计或评分反馈带回同一轮生成。
4. 复核记录用从 1 开始的固定序号关联调用、接收者定义、局部赋值和写入目标。多个位置可共享相同的源码证据和判断理由。每个位置各有一条判断、一个接收者，可关联零个或多个写入目标。

这是对旧分析流程选出的疑点进行的复核。没有进入原清单的写入无法通过本基准测量，因此以下指标仅对这 223 个位置成立。

## 判断边界

按一次调用求值的范围追踪接收者、实参和被调用实现中的直接及间接写入。外层调用链、循环体和后续语句另外判断。以固定版本的模型绑定、Django 行为与仓库内可见的存储配置为前提。部署侧自定义触发器、动态替换与未提供的存储后端超出证据范围。无法确认时保留 `unknown`，不会把信息缺失当成无写入。

| `effect` | 判断依据 |
| --- | --- |
| `write` | 执行写入操作。实际影响行数可以为零，事务也可能回滚 |
| `conditional-write` | 参数或内部数据条件决定是否进入写路径。按可能写入计正类 |
| `lock` | 请求在查询求值时加锁。锁是否实际取得取决于后续求值 |
| `read` | 获取、遍历或消费查询结果 |
| `query` | 构建查询、选择连接或配置关联读取 |
| `unknown` | 缺少决定性依据 |

数据库按模型符号计数。一次调用多次写同一模型只算一个目标。文件或对象存储写入在 `externalWrites` 中单列。该指标不判断事务能否提交、实际写入次数或受影响行数。

## 复现与计分

在 Invaria 仓库根运行。离线测试只使用冻结数据和合成计分用例，无需本地 Saleor 副本。

```sh
node --test compiler/test/saleor-reference.test.mjs
```

已有固定版本的本地 Git 库时，可复核上游源码和依赖锁文件摘要。以下命令利用 Python 标准库解析 Git 对象，逐项核对调用位置、表达式、作用域、局部赋值、接收者导入和模型声明。有原始导出时还可传入 `--input output/semantic-study/may-write.json` 检查其字节摘要。

```sh
node compiler/test/saleor-reference.mjs --saleor output/sources/saleor
```

预测文件是 JSON 数组，每一项对应一个冻结 ID。以下示例使用虚构的 ID 和模型名，接入时应替换为样本中的 ID 和项目内完整的模型符号。

```json
[
  {"id":"example-a","effect":"query"},
  {"id":"example-b","effect":"conditional-write","writeTargets":["src/models.py#Invoice"]},
  {"id":"example-c","effect":"write","writeTargets":["src/models.py#Line"],"targetsComplete":false},
  {"id":"example-d","effect":"unknown"}
]
```

```sh
node compiler/test/saleor-reference.mjs --predictions predictions.json
node compiler/test/saleor-reference.mjs --predictions predictions-with-files.json --resources
```

[评分模块](../compiler/test/saleor-reference.mjs)也导出 `saleorReference`、`scoreSaleor(predictions)` 和 `scoreSaleorResources(predictions)`。前一个函数保留数据库口径的 24 个已知目标对。后一个对应 `--resources`，把标为 `private-storage` 的 5 个目标按声明处补入 `writeTargets`，共 29 对，调用位置仍是原来的 223 个。重复或越界 ID、重复目标和矛盾输入会报错。整批评分保持冻结样本的分母。

- `decisions` 按位置计分。无写入判为写入是 `fp`，有写入判为无写入是 `fn`。预测缺失与显式 `unknown` 计入 `abstained`，按参考正负类分拆。参考自身为 `unknown` 的位置另列，不计入混淆矩阵。
- `targets` 按「位置、完整资源符号」对计分。写到了错误模型时，位置上可能仍然命中写入，目标上同时产生多报与漏报。预测有写入但未给出目标，或预测有写入且声明 `targetsComplete=false` 时，对未列出的已知目标记为目标弃权。若明确判定无写入，则该处已知写入目标均计漏报。已列出且可证伪的错误目标照计多报。若参考仅能确认部分目标，其余预测列作 `unverified`。
- `targets.exact`、`wrong`、`incomplete` 只比较双方都判断为写入的位置。分别表示完整目标集一致、完整但不一致、至少一方仅能列出部分目标。
- `precision` 和 `recall` 分母分别为 TP + FP 和 TP + FN。`overallRecall` 分母还包含真实正类中的弃权。`decisions.coverage` 是已作答位置占参考可判断位置的比例。分母为零时返回 `null`。
- `byEffect` 单列查询、读、锁等类别之间的混淆。`errors` 保留疑点 ID，便于回查原始位置、缺失目标、额外目标和弃权原因。

## 文件写入的独立核验

在[指定提交的本地 Git 库](business-validation.md#复现)和两个固定 wheel 上运行[源码核验程序](../compiler/test/saleor/storage-reference.py)。下载只需一次。程序对照 `uv.lock` 校验 SHA-256，读取压缩包里的 Python 源文和 Git 对象，不安装或导入这些包。

```sh
mkdir -p output/sources/wheels
curl -fL 'https://files.pythonhosted.org/packages/57/23/f91e3911198229e639be6984c690dba7aef21c05f72390ebc5d517c01f8b/django-5.2.20-py3-none-any.whl' \
  -o output/sources/wheels/django-5.2.20-py3-none-any.whl
curl -fL 'https://files.pythonhosted.org/packages/1f/21/3cedee63417bc5553eed0c204be478071c9ab208e5e259e97287590194f1/django_storages-1.14.6-py3-none-any.whl' \
  -o output/sources/wheels/django_storages-1.14.6-py3-none-any.whl
python3 -I -B compiler/test/saleor/storage-reference.py \
  --saleor output/sources/saleor --wheels output/sources/wheels >output/saleor-storage-reference.json
cmp docs/gate/evidence/saleor-storage-reference.json output/saleor-storage-reference.json
```

核验从 5 个调用到 `EventPayload.payload_file`、`private_storage`、`FieldFile.save`、`Storage.save` 和 4 种可能的 `_save` 实现。逻辑资源以 `saleor/core/__init__.py#private_storage` 表示。选择器和默认设置不足以确定部署中的实际路径、容器或桶。[核验记录](gate/evidence/saleor-storage-reference.json)只用于独立对照，未交给预测者或写入裁决。
