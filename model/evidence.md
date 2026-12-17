# 从功能步骤追到实现，再从改动回到业务

[发布商品](../index.html#saleor/chain/publish/productInput)从填写资料开始。点右侧的入口、实体、事务或测试，图上仍保留当前步骤。也可以从[实体与表](../index.html#saleor/entities/Product~fields~name)搜索一个表名、列名或属性，沿已标注的使用位置回到链路。只有外键关系时，邻近的业务入口只作候选。

## 怎样读这些证据

| 位置 | 从哪里得到 | 判断范围 |
| --- | --- | --- |
| 入口与参数 | 公共 GraphQL schema、路由、输入类及具体赋值位置 | 请求样例做过静态检查。示例中的 ID 用占位文本表示。后台任务单列，不套用 HTTP 请求。 |
| 实体与继承树 | Django 注册表、字段对象及源码位置 | 从属性看到定义它的父类。抽象父类可贡献字段，但不一定有表。关联表、反向外键和继承分别显示。 |
| 核对实库 | 在隔离 PostgreSQL 上迁移，再查系统目录 | 显示模型和物理列之间的差异。未表达的复杂约束保留为待核实。可[对接自己的数据库](workbench.md)。 |
| 事务与锁 | 事务装饰器、上下文、锁定查询和回调 | 按具体执行分支分组。一段外层事务用一个框，保存点、锁和提交后回调另标。锁图之外的隐式锁仍可能存在。 |
| 本步测试与整链测试 | 上游测试源码、断言行、pytest 节点标识和运行结果 | 一项测试经过某一步，并不意味着检查了这一步的每个结果。用例定义、测试执行、覆盖缺口单独记录。 |
| 静态规则 | 项目配置、检查脚本、CI 触发条件及 Ruff 实测 | 可以查启用项、忽略原因和实际检查范围。没有运行的工具不显示为通过。 |
| 变更审查 | diff 片段匹配已标注行、函数、字段、迁移、入口或锁 | 同一字段可影响多个步骤。关联位置只是复核起点。测试或规则文件本身的改动单列。 |

本版以 Saleor `b53cd68` 为基准，收录 12 条功能链路、59 个不同的业务步骤。业务使用关系经过人工标注。实体与数据库索引覆盖 137 张对应表，其中部分是框架生成的关联表。通过外键找邻居时仅逐层显示，避免把数百条关系挤进业务图。

## 新增的运行对照

[6 次基础请求](../vendor/saleor-branches.json) 和 [16 次补充请求](../vendor/saleor-checkout-exits.json) 共同覆盖当前提交订单图中的边。预购实验通过 ORM 准备前置配置。支付、通知和邮件等外部作用用替身隔离。结果按路径保存入口、异常与请求完成后的持久状态。复现脚本是 [prove-branches.py](../scripts/prove-branches.py) 和 [prove-checkout-exits.py](../scripts/prove-checkout-exits.py)。

[排序对照](../vendor/saleor-ordering.json) 在固定条件下改变时间与标识顺序。24 次中 18 次通过，6 次复现排序差异。它们与上游选定的 76 个用例分别计数。复现见 [prove-ordering.py](../scripts/prove-ordering.py)。这些实验约束了可复现条件，不能反推每次历史失败的原因。

## 三个可以复核的例子

**名称究竟怎样校验**  
从 [Product.name](../index.html#saleor/chain/publish/productInput/data~Product~fields~name) 出发，核对输入类型、字段声明、模型验证、数据库列，再进入[示例补丁](../index.html#saleor/example/product-name)。在两个临时副本内分别通过 Django 测试客户端发起 12 组 `productCreate` 请求，核对错误码和持久化结果。缺省、null 和空串都被拒绝，单个空格可以写入。上限从 250 改到 120 时，121 个字由写入成功变成 `INVALID`。只改了模型，迁移后的列在两版仍为 250。这个实验模拟创建通知，没有证明存量数据和更新入口都兼容。[实测记录](../vendor/saleor-name-proof.json)绑定基准提交和[补丁](../examples/product-name.diff)的散列。

**下单是不是从头到尾一个事务**  
[切换支付路径](../index.html#saleor/chain/checkout/allocate/tx)可以看出，入口校验、建单与结果返回并不处于同一个外层事务。交易记录路径中，建单块由 `transaction.atomic()` 保证，计价和库存分配在该块内，分配另用保存点。支付对象路径分开进行计价与临时预留、支付、建单。点[双会话回放](../index.html#saleor/chain/checkout/allocate/tx~transaction~create~evidence)，A 执行 `complete_checkout`，B 在指定 SQL 前后尝试立即取锁。返回 `55P03` 表示冲突。缺货时保存点回滚可以先释放其内取得的库存锁，外层结算单锁直到外层事务回滚才释放。观察针对单商品和指定支付条件，模拟了网关、邮件和通知。[实测记录](../vendor/saleor-locks.json)保留了观测顺序。

**模型与数据库能否相互印证**  
[PromotionRule.variants_dirty](../index.html#saleor/entities/PromotionRule~db~variants_dirty) 在 Django 模型中不允许空值，在这一版按迁移生成的 PostgreSQL 表里允许空值。可点开字段定义与迁移文件核实。其余差异中还有被迁移保留的列。差异需要解释，不能按差异数自动统计缺陷。默认 SQLite 演示库按实体声明生成，适合演示连接、查询和外键跳转，比较生产部署时应换成相应库的真实结构。

## 如何增加一条业务链路

1. 在 [saleor.mjs](saleor.mjs) 中添加稳定的链路和步骤标识、中文业务动作和源文件位置。共享步骤沿用既有标识。改变文案和改变行为应当可以区分。
2. 在 [domain.mjs](domain.mjs) 中登记每一步用到的实体与字段、操作角色、入口和保存点。只列本步相关的字段，更深层内容由实体索引展开。在 [provenance.mjs](provenance.mjs) 中登记输入到属性的映射、业务约束与来源行。
3. 在 [transactions.mjs](transactions.mjs) 中逐条写明可能的路径。标注组内步骤、外层事务、保存点和锁定语句。先分开每个会提交的块，再标成功释放、异常回滚和提交后动作。没有动态观测时保留为源码依据。
4. 在 [index-quality.py](../scripts/index-quality.py) 中登记测试节点、断言和检查配置，在 [quality.mjs](quality.mjs) 中区分整链和步骤级证据。若没有直接断言，写清未验证的结果。执行清单改变时需重新运行，不能沿用旧的测试状态。
5. [domain-impact.mjs](../lib/domain-impact.mjs) 将新的定义位置接入统一补丁分析。复核时从用户看到的行为、写入和并发结果判断是否存在结构变化。红色表示修改前，绿色表示修改后，黄色表示节点仍存在而内部发生变化。没有源码变化的反例走独立的情景回放。
6. 重新提取受影响的索引，再运行 `node scripts/index-evidence.mjs`、`npm run build` 和 `npm test`。检查从步骤到来源、从补丁回到步骤的两个方向。构建核对提交、行引用、实体、字段、查询和实验输入，测试覆盖路由、已知差异、版本错配和参数化用例。更换快照时需要复核这些断言。

## 静态检查的复核

[Lint 与静态检查](../index.html#saleor/standards/rules)收录了 18 项入口、工具和独立规则。Ruff 按 `.pre-commit-config.yaml` 指定的 0.12.11 执行，和开发依赖中的 0.12.12 有区别。检查脚本在临时目录读取固定提交下的 Python 文件和配置，排除 `.semgrep/` 与 `vendored/`，不自动修复。可在页面搜索 `F401` 查看未使用导入检查，或搜索 `E501` 定位忽略行长度限制的配置。

```powershell
uv run --no-project --python 3.12 --with 'ruff==0.12.11' python -B -X utf8 scripts/prove-lint.py
npm run build
```

[检查记录](../vendor/saleor-lint.json)保留提交、配置和文件列表的散列、实际生效的规则、忽略项和诊断。351 条启用规则不代表 351 条在每个文件都能触发，空报告也不能证明行为正确。mypy、Semgrep 等工具在这里展示配置和源码依据，未运行整套流水线。

## 可选的再现步骤

只改网页时用 Node.js 24 及 Git 即可。以下命令用于重新运行会执行上游代码的实验。请在可信的固定版本副本上运行，现有报告会被新结果替换。Python 环境、数据库程序与缓存未装入项目包。原实验使用 Windows、Python 3.12、PostgreSQL 15.20 和锁文件中的测试依赖。Windows 下省略三个不适用的监控依赖，兼容层只允许未请求 POSIX 资源限制的运行方式。

在 Invaria 根目录执行以下 PowerShell 命令。将 `$pg` 设为附带 `initdb`、`pg_ctl` 和所需扩展的 [PostgreSQL](https://www.postgresql.org/download/windows/) 程序目录。脚本在本机回环地址新建独立临时集群，自行启动和停止，不读取开发数据库的业务记录。

```powershell
uv venv --python 3.12 --no-project output/saleor-runtime
$py = 'output/saleor-runtime/Scripts/python.exe'
$pg = 'C:\Program Files\PostgreSQL\15\bin'
uvx --from "uv==0.13.5" uv export --project output/sources/saleor --frozen --group dev --no-emit-project --output-file output/saleor-tests.txt --no-emit-package pytest-memray --no-emit-package memray --no-emit-package pywatchman
uv pip install --python $py --require-hashes --no-deps -r output/saleor-tests.txt
& $py -B -X utf8 scripts/index-entities.py
uv run --no-project --python 3.12 --with 'graphql-core==3.2.6' python -B -X utf8 scripts/index-interfaces.py
& $py -B -X utf8 scripts/index-quality.py
& $py -B -X utf8 scripts/prove-saleor.py --pg-bin $pg
& $py -B -X utf8 scripts/prove-locks.py --pg-bin $pg
& $py -B -X utf8 scripts/prove-name.py --pg-bin $pg
& $py -B -X utf8 scripts/prove-quality.py --pg-bin $pg
```

继续复核完整提交订单及排序对照时使用同一运行环境。下列脚本会启动临时数据库并重算各自的实测记录。

```powershell
& $py -B -X utf8 scripts/prove-branches.py --pg-bin $pg
& $py -B -X utf8 scripts/prove-checkout-exits.py --pg-bin $pg
& $py -B -X utf8 scripts/prove-ordering.py --pg-bin $pg
```

上文的 `prove-quality.py` 执行 67 个选定函数展开的 76 个用例。初次运行创建结果，再运行会保留相同提交、清单、数据库和用例集合的既往结果。用例失败会保留结构化结果并返回非零状态，请先核对报告是否完整。[运行记录](../vendor/saleor-quality-runs.json)中四轮分别通过 73、74、74、72 项。五个参数化标识的状态曾变化。页面可定位到具体断言，失败原因仍需单独调查。只运行一次不足以判断稳定性。

```powershell
node scripts/demo-database.mjs
node scripts/index-evidence.mjs
npm run build
npm test
```

如需同时检验现有工作台，在 `npm test` 前设置 `$env:INVARIA_TEST_WORKBENCH_ROOT` 指向本机的工作台代码目录。测试使用临时 SQLite 数据库。设置 `$env:INVARIA_TEST_PYTHON` 可为采集器的独立测试指定 Python 3.12 解释器。
