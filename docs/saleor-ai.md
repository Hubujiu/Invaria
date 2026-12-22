# Saleor 的 223 处潜在写入

固定 [Saleor b53cd68](https://github.com/saleor/saleor/tree/b53cd6818e1bfa31037f27285a248bd89aa1dd06) 原始清单后，静态规则能判明 200 处。对剩余 23 处，两路 AI 独立读源码，提出 6 处写入，另有 17 处认为没有写入。对照独立源码复核，这批样本中的 24 处实际写入路径都被识别。**能完整进入关系图的有 19 处**，另 5 处涉及文件存储，目前只提供候选。

[离线逐条核对表](gate/evidence/saleor-223.html) · [逐项静态判断和评分](gate/evidence/saleor-ai.json) · [生成的配置文件](gate/evidence/saleor-bindings.json) · [两路 AI 的回答](../compiler/test/saleor/ai-answers.json) · [独立参考依据](saleor-reference.md) · [重现实验的脚本](../compiler/test/validate-saleor-ai.mjs)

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

JSON 中 `decisions.overallRecall` 包含未覆盖的写入，`decisions.recall` 仅计算已作答位置。`negativeDecisions` 记录这一口径下判为无写入的次数（`tn + fn`），不能用它推断关闭了多少疑点。实际审批状态在 `approval` 中。

## 哪些交给静态规则

对 `saleor/` 下 1,145 个 Python 文件做全量静态分析，排除测试与迁移目录。输入共 7,281,277 字节，解析错误 0。数据库写入以源码中存在可达路径为准。实验没有运行业务程序、连接数据库、验证事务提交或测量动态执行频率。

- 161 处选择连接或构造查询，包括 `using` 133 处、`select_related` 17 处、`prefetch_related` 8 处、`none` 3 处。
- 10 处 `select_for_update` 配置后续求值时的行锁，11 处 `iterator` 属于读取路径。
- 18 处 `_raw_delete` 有可追踪的 QuerySet 接收者，产生明确写边。

这些判断基于解析出的模型、管理器、调用链、返回值和覆盖方法。遇到无法证明的接收者、别名替换、重写的求值钩子等会继续保留疑点。[Django 正反例](../compiler/test/django-semantics.test.mjs)覆盖了同名非 ORM 方法、查询终结后再调用、间接调用自定义 `reverse`、链式及解构赋值改变行为等情况。

同一源码范围内，[P0](business-validation.md) 的 27,186 条原始疑点在当前 L2 下变为 26,919 条。原始 223 个位置按文件、行列、包围符号、表达式、方法名逐项唯一匹配，4 个编号发生变化，分母不变。当前跨边界 `may-write` 有 23 处，全部在原清单中。这个数量只描述这一风险类别，不能据此推算全项目动态语义的覆盖率。

## 哪些需要独立复核

| 位置 | 写入目标 | 复核结果 |
| --- | --- | --- |
| [开发数据构造 2282 行](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/core/development/random_data.py#L2282) | `Checkout` | `set_country` 收到 `commit=True`，在[方法体](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/checkout/models.py#L412-L420)内调用保存。可完整声明，要求人工批准 |
| [异步 webhook](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/webhook/transport/asynchronous/transport.py) 199、214、411、745 行及[同步 webhook](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/webhook/transport/synchronous/transport.py#L503) | `EventPayload` 和私有文件存储 | [两个管理器方法](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/core/models.py#L159-L203)包含数据写入和文件保存。数据库目标已命中，文件存储缺少独立资源符号，5 条均留作 `partial` |
| 余下 17 处 | 未发现写入 | 6 处 `sellable`、7 处数量注解、2 处 `not_expired`、库存筛选和渠道筛选各 1 处。两路意见留在 `bindings reviews`，均未生成无风险裁决 |

生成和预览不会改变关系图。评测脚本在一次性工作目录中模拟人工导入六条声明，1 条变为 `resolved`，5 条变为 `partial`。静态事实摘要保持不变。模型总访问数从 611 变为 612，总诊断数从 26,919 变为 26,918，门禁仍为 `review`，静态结论仍为 `unknown`。以上数字没有叠加 P0 的手工规则。

另用相同的源码和回答[连续分批生成](ai-provider.md#选择和分批)，每批最多 4 处，每次有草稿写入后先同步。六轮开始时的队列长度依次为 23、19、15、11、7、3。23 处均仅分析一次，最终配置与整批生成逐项相同。待分析队列归零时，6 条声明尚未批准，17 条无写入意见也没有关闭疑点。

按每个位置两次独立请求计算，静态判断后只需 46 次请求，全部交给 AI 需要 446 次。用 `o200k_base` 分别计算最终 23 份上下文的紧凑 JSON，单份为 1,131 至 6,375 个 token，中位数 1,914，均未触发截断。两位分析者的上下文合计 111,782 个 token。这一估算不含指令、输出格式、模型回答、首次弃权后的重试和依据变更实验，不能用作实际计费记录。

## 一次弃权和两个方向的依据变更

1. 在[初次分析](gate/evidence/saleor-ai-first-review.json)中，两路均对 `get_variants_stocks` 弃权。库存筛选本身只生成查询，实参还要求值 `checkout_info.get_country()`。上下文没有相应的实现，同名的另一个类方法可能保存数据。补入根据参数类型和导入关系找到的方法体后，两个独立会话重新分析该位置，判断无写入。另 22 份输入及其配对回答保持不变。
2. 在已模拟批准的临时副本中，只把 `Checkout.set_country` 的保存语句替换为 `return`，保留调用处的 `commit=True`。两个新会话对变更后的上下文[分别判断无写入](../compiler/test/saleor/drift-answers.json)。`sync --reanalyze` 仅重新分析这一处，原裁决变为 `stale`，该位置的写边从 1 变成 0。旧草稿未被删除，不能再次按旧证据批准。
3. 在临时副本的 [sellable 方法](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/product/managers.py#L389-L390)中增加对缺价记录的 `update`，调用方均不变。10 处原先认为无写入的位置触发重分析。[新一轮独立意见](../compiler/test/saleor/write-change-answers.json)均识别出 6 处新增的 `ProductVariantChannelListing` 写入。同类另外 4 处数量注解仍判为无写入。重复同步重跑 0 处。6 条提案都要求人工审批，模拟批准前后写边从 0 增至 6。还原方法后，脚本先核对 10 份上下文与初始输入完全一致，再回放原先的回答。6 条裁决均失效，写边归零。

两个改动都是验证用的受控变更，未修改上游检出，也未计入原始 223 处的误报或漏判统计。具体记录见评分文件的 `counterfactual` 和 `addedWrite`。

## 与 P0 手工声明一起使用

另一次全库回放先模拟批准 [P0 的 7 条手工声明](business-validation.md)，再生成并模拟批准 6 条 AI 声明。两组配置使用同一文件，没有覆盖彼此，静态事实摘要始终相同。P0 的库存筛选在 `warehouse/management.py` 的 `allocate_stocks` 中，本次同名方法的调用在 `order/actions.py` 的 `_create_fulfillment_lines` 中，属于不同位置。

| 模拟审批进度 | 完整裁决 | 部分候选 | 调用关系 | 访问关系 | 诊断 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 仅静态 | 0 | 0 | 6,083 | 611 | 26,919 |
| 采纳手工配置 | 9 | 3 | 6,096 | 611 | 26,910 |
| 再采纳 AI 配置 | 10 | 8 | 6,096 | 612 | 26,909 |

在该副本中将 `StockManager` 的查询集从 `StockQuerySet` 改为 `WarehouseQueryset` 后，10 个库存手工裁决失效，6 条 AI 声明仍有效。此前 17 条无写入意见中有 5 条进入重分析队列。增量与全量重建的静态事实摘要一致。

## 如何复现和解读

从 Invaria 根目录运行。前两行不需要网络、Saleor 检出或模型密钥。后两行使用含上述固定提交的本地 Git 库，[获取方式](business-validation.md#复现)与 P0 相同。评测只从 Git 读取指定提交。

```sh
node --test compiler/test/saleor-ai.test.mjs compiler/test/saleor-reference.test.mjs
mkdir -p output
node compiler/test/saleor-reference.mjs --saleor output/sources/saleor
npm run test:saleor-ai -- --saleor output/sources/saleor \
  --out output/saleor-ai.json --bindings-out output/saleor-bindings.json
```

原始疑点和独立源码复核按固定位置冻结。分析者只接收角色指令和相同的静态上下文，互不可见答案。默认脚本在重新解析源码后对每份上下文校验摘要，逐条回放已取得的独立 AI 回答，预测完成后才加载参考标签。每轮上下文变化都会阻止使用对应的旧回答。离线计分测试可从归档重新构造六组预测。

固定回放与离线计分都会校验上表六组结果的命中、误报、漏判、未决数量和目标完整性。写入变成未决、指向错误模型或清单外出现新的同类疑点，都会导致回归检查失败。即使重新生成归档，这些检查仍然有效。`--live` 记录所选模型的实际表现，允许它与固定回放不同。

经授权并完成[模型配置](ai-provider.md)后，可追加 `--live` 让当前提供方重新分析 23 处。该选项可能传输源码并产生费用，不运行依赖固定初始结果的模拟变更实验。若用不同模型或提示词，请将新结果写入独立文件，保留原始对照。另用本机命令接口逐份回放 46 个独立回答，核验了请求格式、上下文摘要和返回值，六组预测均与内置回放一致。远程适配器只使用模拟响应进行协议测试。

这是一组参与过规则开发与上下文修订的固定回顾样本，未设独立留出集。两位分析者仍可能有相同偏差。对照依据是可见的业务源码和 Django 5.2.20 框架实现。样本不含原始分析器未发现的调用、部署环境中新增的副作用和数据库触发器。观察到的零误报、零明确漏判只适用于该清单。
