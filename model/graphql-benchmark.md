# GraphQL 根字段独立核对

这次核对的问题是，选中一个公开字段，能否回到它的声明行，并分清解析器、框架入口和业务钩子。样本来自 [Saleor 固定提交](https://github.com/saleor/saleor/tree/b53cd6818e1bfa31037f27285a248bd89aa1dd06)。[公开契约](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/graphql/schema.graphql)列出 89 个 Query、334 个 Mutation 和 26 个 Subscription。449 个名字用于核对根字段范围。函数绑定只按下列指定样本计分。

## 两条路线的首轮盲测

先对照 SDL、[根类型组装](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/graphql/api.py#L92-L145)、字段赋值、导入和继承关系，手工固定 10 个 Query、14 个 Mutation，再读取两份隔离输出。原有函数索引只用于核实定义行与 ID。样本覆盖账户、结账、订单、商品、仓库、折扣、支付、翻译和联邦查询等，包含 5 个字段名与类名词序或用词不同的声明。

| 首轮路线 | 登记的根字段 | 报告目标的字段 | 主表声明位置 | 主表位置、目标与角色均相符 | 分歧增补的目标 |
| --- | ---: | ---: | ---: | ---: | ---: |
| A 从 Python 的 Graphene 注册出发 | 447/449 | 447 | Python 22/24 | 22/24 | 4/4 |
| B 从 SDL 契约出发，另查 Python 证据 | 449/449 | 422 | SDL 24/24 | 24/24 | 0/4 |

A 漏掉联邦构造器后加的 `_entities` 和 `_service`。后者绑定工厂返回的闭包。B 在 `menu` 及全部 26 个订阅处保留未绑定。两条路线都正确处理 5 个别名，均未命中 12 个错误名称或根类型反例及 15 个误连反例。两个原型同时给出目标的 420 个字段结果一致，这部分未逐项人工审计。

两者在 14 个 Mutation 上都列出 4 个 `mutate` 入口和 10 个 `perform_mutation` 钩子。另查证据，能定位 14 个框架入口与 10 个类方法分派点。比如 [BaseMutation.mutate](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/graphql/core/mutations.py#L550-L563) 在权限检查后才可能进入业务钩子。继承的通用钩子还可能委托具体类的 `save` 或 `bulk_action`。一个目标能说明的范围有限。

首轮保留原始评分，原型与上游源码不随轻量包分发。下面的复测使用公开分析器，已经吸收首轮反馈。

## 分歧增补

知道两路在哪些字段有分歧之后，另列 4 项，独立于 24 项主表。

- [menu](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/graphql/menu/schema.py#L32-L42) 的 `name` 是输入参数。根解析器先处理默认渠道，再委托同名模块函数。
- [event 和 orderBulkCreated](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/graphql/webhook/subscription_types.py#L3102-L3124) 按根类方法名绑定。前者包装收到的对象，后者还会核对事件类型，并可按渠道筛选订单。
- [draftOrderCreated](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/graphql/webhook/subscription_types.py#L2874-L2899) 显式指定共享解析器。24 个订阅复用这个函数，函数体只包装事件对象。不能据此推断订单创建逻辑。共享订阅另作一致性检查，与增补表重叠 1 项。

## 当前复测

默认分析从代码寻找装配和处理位置。若用户提供一份契约，再用 SDL 解析器独立列出根声明。这样既能用于没有签入契约的代码仓库，也能面对尚未提供实现的接口项目。两份来源出现差异时，各自保留文件行，避免按名称把旧契约接到新函数。

| 复核范围 | 结果 |
| --- | --- |
| Graphene 注册 | 26 个声明文件中的 449 个根字段，公开名与固定契约的 449 项全部对应。它们指向 361 个不同的函数位置。 |
| 独立主表 | 24/24 对上声明、目标和角色，包括 10 个解析方法、4 个变更入口和 10 个业务钩子。其中 19 项带包装标记。 |
| 分歧与共享函数 | 增补的 4/4 项位置与角色匹配，2 项带包装标记。24 个共享解析方法的订阅均定位到同一函数。两组有重叠。 |
| 反例 | 12 个错误名称或操作类型、15 个主表错误目标和 2 个增补错误目标均未命中。 |
| 显式契约 | 单独核对 449/449 处根字段及类型声明行。全部留空实现。两种来源同时展示仍是这批相同的公开名。 |

`wrapped: true` 标出经过装饰器或字段包装的声明。表内按静态声明位置与语法角色核对，单列其中的包装项。即使声明位置、函数和角色全部匹配，也无法据此确认实际运行顺序、唯一实现或权限检查结果。

全仓共 440 个字段带包装标记。接入前后以同一提交和空翻译表独立生成报告，22,989 个函数、148,813 个调用记录、7 个 HTTP 声明、4,505 个入口、1,821 条诊断与既有问题逐项相同。另有 3 个只含声明的文件进入可翻译清单。它们不能凭此获得调用关系。

## 外部样本

[固定清单](graphql-public.json)记录另外三个项目的提交、文件、Git blob、SHA-256 及预期位置。共五份源文件。首轮和复测使用同一份清单。只读取所选文件，未启动上游服务。

| 来源 | 首轮声明 | 复测声明 | 复测结果 |
| --- | ---: | ---: | --- |
| [Graphene](https://github.com/graphql-python/graphene/tree/82903263080b3b7f22c2ad84319584d7a3b1a1f6) | 3/3 | 3/3 | 三个显式解析方法均定位正确，嵌套对象的字段未列为根。 |
| [Graphene Django](https://github.com/graphql-python/graphene-django/tree/0e6ef22a87dfaa3c22fce62ddcd7d91d6fe1a830) | 1/9 | 9/9 | 补上通过两个外部模块组合的父类与框架字段。九项均无可定位的应用处理函数。 |
| [gqlgen](https://github.com/99designs/gqlgen/tree/541acbff7fb4589412af0627868c7a133cfb4fdf) | 5/5 | 5/5 | 仅提供 SDL。按自定义根找出三项查询和两项变更，未虚构实现。 |

复核时在本地目录下按项目名 `graphene`、`graphene-django`、`gqlgen` 放置清单中的文件，保留仓库相对路径。运行 `node tests/graphql-public.acceptance.mjs /path/to/copies`。无需下载全部历史。清单中的副本不随包提供。

[烘焙店](../examples/rough-graphql/README.md) 是另一项独立对照。柜台与归档各自定义批次查询。自动分析必须分清接口装配位置、显式解析器、覆盖方法和无法定位的实现。进程内的 12 次实验只用于核对自建样本。运行 `python -B scripts/replay-roast.py` 可核对提交的记录与源文件。
## 离线复核

使用 Python 3.12 和 Git，准备与上述提交一致的本地 Saleor 源码。完整开发目录的默认位置是 `output/sources/saleor`。已有同版完整报告时只需运行第二条命令。

```sh
python -B -X utf8 skills/invaria-flow/scripts/analyze.py output/sources/saleor --head b53cd6818e1bfa31037f27285a248bd89aa1dd06 --engine native --title 'Saleor · 业务与接口全景' --labels examples/saleor-full.labels.json --out output/saleor-full
python -I -B -X utf8 scripts/evaluate-graphql.py output/saleor-full --source output/sources/saleor
```

[验收脚本](../scripts/evaluate-graphql.py)只读本地文件，检查提交号、61 份源文件的字节摘要、报告中的函数定义位置及[独立清单](graphql-cases.json)。清单 SHA-256 为 `98a9acde1b400070352bbe91c7bca891f163d1eb50f648508b180725c0218adb`，保留两次原始标注的摘要，移除了上游源码摘录。

每个正例核对根操作类型、公开名字、Schema 注册位置、字段赋值行、函数 ID、定义行和角色。钩子还须能追到框架入口，直接类方法分派另核对调用行。`candidate` 和 `unresolved` 不计目标命中。源码版本不符、声明遗漏、样本误连或对照失败时，命令以非零状态退出。

可在分析命令中增加 `--graphql-schema saleor/graphql/schema.graphql`，另选输出目录并将验收命令指向该目录。此时额外核对 SDL 的 449 个声明及根类型行，要求它们保持未绑定。Python 与 SDL 两种来源分开计数，避免把同名字段直接连到实现。样本来自一个项目且特意选取了别名、继承和易混淆的定义，分数不能外推到任意仓库。
