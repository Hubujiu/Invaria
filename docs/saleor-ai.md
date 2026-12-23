# Saleor 的 223 处潜在写入

固定 [Saleor b53cd68](https://github.com/saleor/saleor/tree/b53cd6818e1bfa31037f27285a248bd89aa1dd06) 的原始 223 个位置后，静态规则判明 200 处。对剩余 23 处回放两路独立意见，提出 6 处写入，17 处认为没有写入。对照独立源码复核，这批样本中的 24 处潜在写入都被识别。**模拟批准后完整进入关系图的有 19 处**。另 5 处现已识别出模型与逻辑文件存储两个目标，仍保留为部分候选。

[当前逐项评分](gate/evidence/current/saleor-resources.json) · [待审配置](gate/evidence/current/saleor-resource-bindings.json) · [五处新意见](../compiler/test/saleor/storage-answers.json) · [全部 23 处复测](gate/evidence/current/saleor-prompt.json) · [后端源码核验](gate/evidence/saleor-storage-reference.json) · [库存变更](gate/evidence/current/saleor-stock-reviewed.json) · [跨项目留出实验](django-validation.md)

交接基线为 `741871b`。新环境安装依赖并重新取得上游后，原脚本生成的[评分](gate/evidence/saleor-ai.json)和[配置](gate/evidence/saleor-bindings.json)与提交中的两份归档逐字节相同。[原始离线核对表](gate/evidence/saleor-223.html)和[原 23 组回答](../compiler/test/saleor/ai-answers.json)保留当时仅计数据库目标的口径。现在的[脚本](../compiler/test/validate-saleor-ai.mjs)对 18 份不变的输入继续校验原回答，另外 5 份提供了新证据，由互相隔离的提议、复核会话重新分析后冻结。未调用真实远程模型 API。

## 与前一阶段的差异

三层架构第一版在同一上游提交重跑了默认回放、更新指令的回放和库存管理器变更。相对 `39dd690`，五份当前归档只有插件、事实、存储依据、声明和复核相关的摘要发生变化。两轮评分、意见、各位置的目标和模拟采纳结果均保持原值。库存变更的增量分析与全量相同，还原后事实摘要与原先相同。失去返回值证明的 7 处求值仍有独立疑点，两路均未给出足够依据。

原始队列中有 4 个编号变化，均回到同一源码位置核对。当前只对固定的 223 个位置给出误报与漏判口径，不能据此推断整个仓库的召回率。所有已知写入共同涉及 29 对位置和资源，检测命中 29 对。5 个附加存储仍缺部署选择和授权依据。没有调用远程模型，也未向真实业务项目写入批准。

| 同一批 1,145 个文件 | 静态调用 | 读取 | 写入 | 疑点总数 |
| --- | ---: | ---: | ---: | ---: |
| [4ea95da 阶段](gate/evidence/saleor-resources.json) | 6,083 | 314 | 297 | 26,919 |
| [当前回放](gate/evidence/current/saleor-resources.json) | 6,081 | 318 | 297 | 28,606 |

新增的操作数和延迟执行疑点也进入总数。疑点增加本身不能算作准确率改善。跨项目比较见[四批冻结评测](generalization.md)。

## 误报与漏判

判断单位是原始清单中的一次调用。参考数据中 24 处可能写入数据库，另 199 处不写库。将条件写入计为写入，将查询求值时的锁单列。未决指没有对该位置作出二元判断。漏判专指把有写入的调用明确判为无写入。整体写入召回率始终以 24 为分母，未决中的真实写入也计作未覆盖。

| 可用证据 | 正确识别写入 | 正确识别无写入 | 误报 | 漏判 | 未决（其中有写入） | 整体写入召回率 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| L2 静态规则 | 18 | 182 | 0 | 0 | 23（6） | 75.00% |
| L2 加提议者单独判断 | 24 | 199 | 0 | 0 | 0 | 100% |
| L2 加复核者单独判断 | 24 | 199 | 0 | 0 | 0 | 100% |
| L2 加两路一致判断 | 24 | 199 | 0 | 0 | 0 | 100% |
| L2 加可生成的写入候选 | 24 | 182 | 0 | 0 | 17（0） | 100% |
| L2 加模拟审批后的完整关系 | 19 | 182 | 0 | 0 | 22（5） | 79.17% |

如果下游只消费完整写边，仍会缺少 **5/24** 处已知写入。应同时看 `partial` 和待复核清单。将 223 条告警全部当成确定写入，会把 199 处无写入调用当成写入。原工具标记的是风险疑点，不能把它们直接算成历史误报。

[原标注](saleor-reference.md)的 `externalWrites` 已列出这 5 次外部写入。按同一位置的不同资源分开计，共 24 个数据库目标对和 5 个文件目标对。仅静态命中 **18/29**，加一致意见命中 **29/29**，其中 5 个位置仍有开放目标集。仅计静态边与模拟审批后的完整补充边时为 **19/29**。这 5 个位置的整条声明都只作候选，因此仍缺 5 条模型边和 5 条文件边。

JSON 中 `decisions.overallRecall` 包含未覆盖的写入，`decisions.recall` 仅计算已作答位置。`negativeDecisions` 记录这一口径下判为无写入的次数（`tn + fn`），不能用它推断关闭了多少疑点。实际审批状态在 `approval` 中。

## 哪些交给静态规则

对 `saleor/` 下 1,145 个 Python 文件做全量静态分析，排除测试与迁移目录。输入共 7,281,277 字节，解析错误 0。数据库写入以源码中存在可达路径为准。实验没有运行业务程序、连接数据库、验证事务提交或测量动态执行频率。

- 161 处选择连接或构造查询，包括 `using` 133 处、`select_related` 17 处、`prefetch_related` 8 处、`none` 3 处。
- 10 处 `select_for_update` 配置后续求值时的行锁，11 处 `iterator` 属于读取路径。
- 18 处 `_raw_delete` 有可追踪的 QuerySet 接收者，产生明确写边。

这些判断基于解析出的模型、管理器、调用链、返回值和覆盖方法。遇到无法证明的接收者、别名替换、重写的求值钩子等会继续保留疑点。[Django 正反例](../compiler/test/django-semantics.test.mjs)覆盖了同名非 ORM 方法、查询终结后再调用、间接调用自定义 `reverse`、链式及解构赋值改变行为等情况。

同一源码范围内，[P0](business-validation.md) 的 27,186 条原始疑点在交接版本及 `4ea95da` 阶段均变为 26,919 条，当前为 28,606 条。原始 223 个位置按文件、行列、包围符号、表达式、方法名逐项唯一匹配，4 个编号发生变化，分母不变。原清单中跨边界 `may-write` 有 23 处。新增识别的 28 个继承模型调用由普通疑点转为同类潜在写入，共 **51** 处。变化发生在疑点类型和范围，总数保持不变。

另外 28 处采用独立的[位置清单](../compiler/test/saleor/indirect-sites.json)、[双路回答](../compiler/test/saleor/indirect-answers.json)和[源码标注](../compiler/test/saleor/indirect-review.json)。代码能证明同文件内的模型继承链，但不能假定管理器行为、字段扩展、数据表都符合默认约定。试分析识别到 14/14 处潜在写入与 14/14 处无写入，3 个完整待审提案、11 个部分候选，11 份上下文有截断。全程没有审批。它们来自新识别出的告警，只作单独回归，不并入原 223 或跨项目留出样本。

## 哪些需要独立复核

| 位置 | 写入目标 | 复核结果 |
| --- | --- | --- |
| [开发数据构造 2282 行](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/core/development/random_data.py#L2282) | `Checkout` | `set_country` 收到 `commit=True`，在[方法体](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/checkout/models.py#L412-L420)内调用保存。可完整声明，要求人工批准 |
| [异步 webhook](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/webhook/transport/asynchronous/transport.py) 199、214、411、745 行及[同步 webhook](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/webhook/transport/synchronous/transport.py#L503) | `EventPayload` 和 `private_storage` | [两个管理器方法](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/core/models.py#L159-L203)包含数据写入和文件保存。两路均列出两个资源并保留 `complete=false`，5 条都是 `partial` |
| 余下 17 处 | 未发现写入 | 6 处 `sellable`、7 处数量注解、2 处 `not_expired`、库存筛选和渠道筛选各 1 处。两路意见留在 `bindings reviews`，均未生成无风险裁决 |

生成和预览不会改变关系图。评测脚本在一次性工作目录中模拟人工导入六条声明，1 条变为 `resolved`，5 条变为 `partial`。静态事实摘要保持不变。模型总访问数从 611 变为 612，总诊断数从 26,919 变为 26,918，门禁仍为 `review`，静态结论仍为 `unknown`。以上数字没有叠加 P0 的手工规则。

交接版本另用相同的源码和回答[连续分批生成](ai-provider.md#选择和分批)，每批最多 4 处，每次有草稿写入后先同步。六轮开始时的队列长度依次为 23、19、15、11、7、3。23 处均仅分析一次，最终配置与整批生成逐项相同。待分析队列归零时，6 条声明尚未批准，17 条无写入意见也没有关闭疑点。

原清单按每处两次独立请求计算，静态判断后需要 46 次，全部交给 AI 需要 446 次。用 `o200k_base` 计算当前 23 份上下文的紧凑 JSON，单份为 1,131 至 6,375 个 token，中位数 2,225，均未截断。两位分析者合计约 123,812 个输入 token，交接版本为 111,782 个。新增继承组另需 56 份回答。以上不含指令、格式约束、模型回答、重试和依据变更实验，不能用作实际计费记录。

## 用当前指令重新分析全部 23 处

[跨项目首测](django-validation.md#只改指令能否避免漏判)暴露了一个问题。分析者发现另一个资源可能被写入，却因无法引用那个目标而回答无写入。更新后的[两路指令](../compiler/ai/analysts.mjs)要求分别检查所有可能目标，没有可引用的写入目标时应弃权。

以完全相同的 23 份上下文做了一轮对照。两个角色各分五批，每批由一个独立会话处理 4 或 5 个请求。会话只接收本批该角色的请求，不接收先前回答、另一角色的意见或参考标注。每条按请求单独回答，同批共用会话，同一模型可能有共同偏差。重新取得[全部 46 份回答](../compiler/test/saleor/prompt-answers.json)后，校验角色指令、格式契约和各自的上下文摘要，再经过现有生成、预览、临时模拟审批和评分流程。该轮没有调用远程模型 API。

与默认回放相比，提议者的 16 份、复核者的 19 份回答引用了不同的证据集合。逐条比对，行为判断、目标集合和完整性标记保持一致。[六组分数](gate/evidence/current/saleor-prompt.json)也都相同。[本轮的 6 条声明](gate/evidence/current/saleor-prompt-bindings.json)均有新的回答摘要与声明摘要。其中 5 个部分候选的依据摘要也变了，`Checkout` 的依据摘要保持不变。仍有 17 条未关闭的无写入意见。这次对照只说明在这些已知位置上重新作答的结果，不能用于估算新项目的准确率。

## 五处文件写入的依据

三个批量入口与两个单条入口都经过 `EventPayload.payload_file`。L2 从显式 `FileField(storage=...)` 追到[经类型声明的延迟存储对象](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/core/__init__.py#L42-L51)。逻辑目标是 `saleor/core/__init__.py#private_storage`。模型、存储对象、代理类和实现类分别记录，声明不会产生读写边。

[独立源码校验](../compiler/test/saleor/storage-reference.py)读取锁定的 Django 5.2.20 与 django-storages 1.14.6。Django 的 `FieldFile.save` 先调用 `self.storage.save`，随后才按参数决定是否保存模型。因此批量路径的 `save_instance=False` 仍允许保存文件。`Storage.save` 把内容交给后端的 `_save`。

| [源码默认配置](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/settings.py#L593-L599)按顺序取首个真值 | 后端 | 可能的写入位置 |
| --- | --- | --- |
| `AWS_MEDIA_PRIVATE_BUCKET_NAME` | S3 | `storages/backends/s3.py:565` 的 `upload_fileobj` |
| `GS_MEDIA_PRIVATE_BUCKET_NAME` | GCS | `storages/backends/gcloud.py:224–230` 的 `upload_from_file` |
| `AZURE_CONTAINER_PRIVATE` | Azure | `storages/backends/azure_storage.py:282–289` 的 `upload_blob` |
| 上述均未启用 | 文件系统 | `django/core/files/storage/filesystem.py:140` 的 `write` |

第三方源码核验只供独立复查。生产分析没有执行设置、解析部署环境、连接对象存储，或把这份校验结果当作固有规则。L2 的 `storageConfig.incomplete=false` 表示识别到该源码快照中的配置候选，`storageInputsIncomplete=true` 仍表明实现及输入缺少足够依据。要确认完整目标，仍需可信的部署变体、后端选择、资源身份与所有权证据，且要覆盖代理与自定义后端的其他作用。缺少这些依据时保留部分候选。

复核者可以[将脱敏的部署清单加入现有声明的重验依据](business-bindings.md#把存储配置变化纳入重验)，核对异步任务与同步进程各自加载的设置、实际采用的后端及其写入范围。对每个变体分别确认数据库和文件存储的所有者、允许写入的入口，再检查路径上的假设。单独给出一个桶名、在 `condition` 写上条件，或只提供四个可能类名，都不足以得出完整结论。

## 库存管理器改动

用固定源码将 `StockManager` 的查询集从 `StockQuerySet` 替换为 `WarehouseQueryset`，保持调用方不变。[旧结果](gate/evidence/saleor-stock-drift.json)记录原 17 处写入和 16 处读取，其中 7 处读取变成 `missing`。查询集返回值证明中断后，原实现只保留上游方法疑点，消费其返回值的迭代、条件判断或转换失去直接归因。

[新结果](gate/evidence/current/saleor-stock-reviewed.json)逐个匹配原 33 个位置。旧确定边全部撤回，33 个位置均保留独立的待审 `may-write`，其中 17 处为跨边界复核，16 处为内部警告。原因分别是 19 个方法受覆盖钩子影响、7 个求值钩子可能改变、7 个返回值无法证实。最后 7 处包括 5 个迭代、1 个布尔判断和 1 个列表转换。当前接收者没有定义原查询链依赖的若干方法，链本身可能无法构造。7 份材料中有 6 份可逐条核对[原回答](../compiler/test/saleor/stock-answers.json)。另 1 份包括新增的外层符号依据，由两个独立会话[重新分析](../compiler/test/saleor/stock-context-answers.json)。7 处均弃权。没有恢复确定读边，增量和全量结果相同，还原源码后回到原始事实摘要。

以下 7 处的共同缺口都是原查询集提供的方法在新查询集上无法核实。链接打开固定上游原文，变更只发生在实验副本中。

| 位置 | 消费方式 | 失去依据的方法 | 动作 |
| --- | --- | --- | --- |
| [checkout/complete_checkout.py:2019](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/checkout/complete_checkout.py#L2019) | 字典推导迭代 `stocks` | `get_variants_stocks` | 复核 |
| [graphql/warehouse/dataloaders.py:678](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/graphql/warehouse/dataloaders.py#L678) | `list(stocks_qs)` | `annotate_available_quantity` | 复核 |
| [order/actions.py:1153](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/order/actions.py#L1153) | 迭代 `stocks` | `for_channel_or_country` | 复核 |
| [warehouse/availability.py:557](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/warehouse/availability.py#L557) | `if not stocks` | `get_variant_stocks` | 警告 |
| [warehouse/channel_stock_availability.py:307](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/warehouse/channel_stock_availability.py#L307) | 迭代 `available_rows` | `annotate_available_quantity` | 警告 |
| [warehouse/management.py:644](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/warehouse/management.py#L644) | 直接迭代调用结果 | `annotate_available_quantity` | 警告 |
| [warehouse/models.py:209](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/warehouse/models.py#L209) | 迭代 `stocks_qs` | `annotate_available_quantity` | 警告 |

## 一次弃权和三种依据变更

1. 在[初次分析](gate/evidence/saleor-ai-first-review.json)中，两路均对 `get_variants_stocks` 弃权。库存筛选本身只生成查询，实参还要求值 `checkout_info.get_country()`。上下文没有相应的实现，同名的另一个类方法可能保存数据。补入根据参数类型和导入关系找到的方法体后，两个独立会话重新分析该位置，判断无写入。另 22 份输入及其配对回答保持不变。
2. 在已模拟批准的临时副本中，只把 `Checkout.set_country` 的保存语句替换为 `return`，保留调用处的 `commit=True`。两个新会话对变更后的上下文[分别判断无写入](../compiler/test/saleor/drift-answers.json)。`sync --reanalyze` 仅重新分析这一处，原裁决变为 `stale`，该位置的写边从 1 变成 0。旧草稿未被删除，不能再次按旧证据批准。
3. 在临时副本的 [sellable 方法](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/product/managers.py#L389-L390)中增加对缺价记录的 `update`，调用方均不变。10 处原先认为无写入的位置触发重分析。[新一轮独立意见](../compiler/test/saleor/write-change-answers.json)均识别出 6 处新增的 `ProductVariantChannelListing` 写入。同类另外 4 处数量注解仍判为无写入。重复同步重跑 0 处。6 条提案都要求人工审批，模拟批准前后写边从 0 增至 6。还原方法后，脚本先核对 10 份上下文与初始输入完全一致，再回放原先的回答。6 条裁决均失效，写边归零。
4. 将 `settings.py` 中一个后端的字符串常量换为无法静态解析的调用。5 处部分裁决先变成 `stale`，还有 1 条无写入意见的间接依赖改变，即使展示给模型的内容摘要没变也需重验。共 6 处重新请求两路分析。实验刻意让提供方失败，确认不会生成新声明。还原源码并普通同步后，5 处仍过期，来自它们的完整写边依然为 0。

三种受控变更只发生在临时目录中，未修改上游检出，也未计入原始 223 处的误报或漏判统计。具体记录见[评分文件](gate/evidence/current/saleor-resources.json)的 `counterfactual`、`addedWrite` 和 `storageDrift`。

## 手工声明与 AI 声明一起使用

以下是 `4ea95da` 阶段的组合实验，保留当时的全库计数。先模拟批准 [P0 的 7 条手工声明](business-validation.md)，再生成并模拟批准 6 条 AI 声明。逐条核对同一配置文件中的 7 条手工声明，合并前后内容相同。三步的静态事实摘要相同，数量与交接版本一致。P0 的库存筛选在 `warehouse/management.py` 的 `allocate_stocks` 中，本次同名方法的调用在 `order/actions.py` 的 `_create_fulfillment_lines` 中，属于不同位置。

| 模拟审批进度 | 完整裁决 | 部分候选 | 调用关系 | 访问关系 | 诊断 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 仅静态 | 0 | 0 | 6,083 | 611 | 26,919 |
| 采纳手工配置 | 9 | 3 | 6,096 | 611 | 26,910 |
| 再采纳 AI 配置 | 10 | 8 | 6,096 | 612 | 26,909 |

在该副本中将 `StockManager` 的查询集从 `StockQuerySet` 改为 `WarehouseQueryset` 后，10 个库存手工裁决失效，6 条 AI 声明仍有效。此前 17 条无写入意见中有 5 条进入重分析队列。增量与全量重建的静态事实摘要一致。还原源码后静态事实回到原值，10 个过期裁决没有重新生效。

## 真实版本往返

在 `4ea95da` 阶段另做了一次[按 23 个原疑点 ID 追踪的版本切换](gate/evidence/saleor-revision-drift.json)。使用当前指令的冻结回答，在临时目录模拟批准 6 条声明，保留同一数据库和绑定文件。按相同范围将 Python 源码从 [b53cd68](https://github.com/saleor/saleor/tree/b53cd6818e1bfa31037f27285a248bd89aa1dd06) 换为较早的 [62c1fd3](https://github.com/saleor/saleor/tree/62c1fd378587345ab245bc242baf52456cde7f51)。两个版本相差 174 个文件路径，含 165 个修改、7 个移除和 2 个新增，改名按移除后新增计。普通同步后检查 `bindings context --stale-only`，再用全量同步核对事实摘要。最后换回原源码并普通同步。中途没有请求模型、写入新意见或重新批准。

| 步骤 | 查得到的原 ID | 完整 / 部分 / 过期 / 待审 | 需重分析 | 有效补充写边 |
| --- | ---: | ---: | ---: | ---: |
| 模拟批准后 | 23 | 1 / 5 / 0 / 17 | 0 | 1 |
| 换到较早版本 | 16 | 0 / 0 / 5 / 11 | 10 | 0 |
| 恢复原版本 | 23 | 0 / 0 / 5 / 18 | 0 | 0 |

较早版本中，5 条文件写入部分裁决有 4 条因业务依据变化过期，1 条因调用方代码变化过期。另有 5 条无写入意见需重新分析。找不到的 7 个 ID 中，6 个对应较早版本尚未引入的 `sellable` 调用，另一个是[同一调用在原文件路径上](https://github.com/saleor/saleor/blob/62c1fd378587345ab245bc242baf52456cde7f51/saleor/core/utils/random_data.py#L2314)的 `set_country`。旧批准不会按相似表达式迁移。这组 ID 变化与库存实验中的 7 处求值是两组不同的位置。

较早版本的增量和全量静态摘要相同。恢复后摘要也回到原值。此时原草稿的依据重新匹配，重分析队列为空，已有 5 条过期裁决仍需复核，重新出现的 `set_country` 也只处于待审状态。**队列为空不代表批准已经生效。** 这是独立的历史检查，未将较早版本按原标签计分。

## 如何复现和解读

从 Invaria 根目录运行。离线测试不需要网络、Saleor 检出或模型密钥。全量回放使用含上述固定提交的本地 Git 库，[获取方式](business-validation.md#复现)与 P0 相同。评测只从 Git 读取指定提交。[独立核验后端源码](saleor-reference.md#文件写入的独立核验)另需取得两个锁定版本的 wheel。

```sh
node --test compiler/test/saleor-{ai,reference,resources,storage-reference}.test.mjs
mkdir -p output
node compiler/test/saleor-reference.mjs --saleor output/sources/saleor
npm run test:saleor-ai -- --saleor output/sources/saleor \
  --out output/saleor-resources.json --bindings-out output/saleor-resource-bindings.json
npm run test:saleor-ai -- --saleor output/sources/saleor --prompt-replay \
  --out output/saleor-prompt.json --bindings-out output/saleor-prompt-bindings.json
npm run test:saleor-stock -- --saleor output/sources/saleor --full \
  --out output/saleor-stock-reviewed.json
cmp docs/gate/evidence/current/saleor-resources.json output/saleor-resources.json
cmp docs/gate/evidence/current/saleor-resource-bindings.json output/saleor-resource-bindings.json
cmp docs/gate/evidence/current/saleor-prompt.json output/saleor-prompt.json
cmp docs/gate/evidence/current/saleor-prompt-bindings.json output/saleor-prompt-bindings.json
cmp docs/gate/evidence/current/saleor-stock-reviewed.json output/saleor-stock-reviewed.json
```

原始疑点和独立源码复核按固定位置冻结。分析者只接收角色指令和相同的静态上下文，互不可见答案。默认脚本在重新解析源码后对每份上下文校验摘要，逐条回放已取得的独立 AI 回答，预测完成后才加载参考标签。每轮上下文变化都会阻止使用对应的旧回答。离线计分测试可从归档重新构造六组预测。

固定回放与离线计分都会校验上表六组结果的命中、误报、漏判、未决数量和目标完整性。写入变成未决、指向错误资源或两张清单外出现新的同类疑点，都会导致回归检查失败。即使重新生成归档，这些检查仍然有效。默认回放保留指令调整前的回答、继承样本和依据变更实验。`--prompt-replay` 只回放新指令下重新取得的 23 对回答，执行相同的验收断言，不能与 `--live` 混用。`--live` 记录所选模型的实际表现，允许它与固定回放不同。

经授权并完成[模型配置](ai-provider.md)后，可为 `test:saleor-ai` 追加 `--live` 让当前提供方重新分析 23 处。该选项可能传输源码并产生费用，跳过另 28 处的冻结回放和依赖固定初始结果的模拟变更实验。请将新结果写入独立文件，保留原始对照。交接版本曾用本机命令接口逐份回放 46 个独立回答，六组预测均与内置回放一致。远程适配器只使用模拟响应进行协议测试。

这 223 处参与过规则开发与上下文修订。两位分析者仍可能有相同偏差。样本不含原始分析器未发现的调用、部署环境中新增的副作用和数据库触发器。观察到的零误报、零明确漏判只适用于该清单。另见[新项目独立抽样和留出实验](django-validation.md)，其中一次首测出现了明确漏判。
