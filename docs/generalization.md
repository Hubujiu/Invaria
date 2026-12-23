# 跨项目语义验证

把两个问题分开看。第一次接触一批代码时能发现多少读写，决定了结果能推广多远。看过答案之后能否稳定消除同类错误，决定了当前实现能否回归。两组数字分别保存。

## 版本固定后的独立验证

[按入口查看证据和两份判断](gate/evidence/release-holdout/report.html) · [逐项原始计分](gate/evidence/release-holdout/counts.json)

[最后一组的计划、原始判断、路径与复现命令](gate/evidence/release-holdout/METHODS.md)与下方四批分开保存。引擎 `6f025f1` 冻结后，另取 4 个未参与前四批的仓库，分别用 Go、Java、JavaScript 和 Python 实现。在每个容器类中预先指定一个状态字段，按原枚举规则取得 47 个入口。两名分析者各自阅读固定文件，预测封存后才将判断并入计分。没有为这些样本修改引擎。

| 方向 | 正例 | 静态确认 | 仅候选 | 未覆盖 | 负例 | 完整排除的负例 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 读 | 25 | 13 | 9 | 3 | 20 | 6 |
| 写 | 18 | 7 | 9 | 2 | 23 | 7 |

5 个未覆盖正例均留为未知。43 个负例上没有错误静态确认和额外候选，其中 30 个仍不能完整排除。另有 4 个初始化写、4 个因基类不可见而无法判定的方向。批量修改、跨构造器调用和同时取值并删除的操作有遗漏。这组只检验容器的一个指定状态，不能与下方结果简单合并。

**开封后的架构第一版复测**沿用同一清单和两份判断。[复测记录](gate/evidence/generalization/architecture-v1/holdout/exclusions.json)中读为 13 个静态确认、10 个仅候选、2 个未覆盖，写为 7 个静态确认、9 个仅候选、2 个未覆盖。使用删除操作返回的旧值多识别到 1 个候选读。合计覆盖 39/43，完整排除仍为 13/43，已知负例上无额外候选或错误确认。这是回归结果，首测数字与引擎快照留在原处。

## 先看未见样本

四批合计 **39 个不同的公开仓库、6 种语言、707 条抽样记录**。语言为 JavaScript、TypeScript、Python、Go、Java、C#。每个项目只取固定提交中的指定文件。样本按场景选取，不能据此推算任意项目的准确率。冻结范围、入口和预测之后才打开标注。两份独立源码判断有分歧时保留分歧，声明无法定位时保留原始分母。隔离的分析会话可能有共同偏差，仍需独立人工核验。

下表只统计资源组。每行是**当时冻结的引擎**首次预测，命中包括静态确认和开放候选。“错误排除”指独立标注认为有操作，查询却给出完整否定。未覆盖还包括引擎明确保留未知的情况。

| 批次与抽样依据 | 入口 | 入口与资源组合 | 首测读命中 | 首测写命中 | 错误排除读 / 写 |
| --- | ---: | ---: | ---: | ---: | ---: |
| [第一批](../compiler/test/generalization/resources/METHODS.md) | 53 | 66 | 18/34 | 15/26 | 0 / 0 |
| [第二批](../compiler/test/generalization/unseen/METHODS.md) | 89 | 110 | 7/60 | 11/49 | 11 / 8 |
| [第三批](../compiler/test/generalization/third/METHODS.md) | 85 | 124 | 35/81 | 30/60 | 4 / 0 |
| [第四批](../compiler/test/generalization/fourth/METHODS.md) | 132 | 240 | 54/99 | 53/86 | 2 / 0 |

第四批包含 8 个新仓库、70 份文件和 15 个逻辑资源。按照[标注开封前固定的计分规则](../compiler/test/generalization/fourth/SCORING.md)，[首次预测](gate/evidence/generalization/fourth/freeze.json)保留 5 处解析错误和两次错误排除。查漏时不能用后来改进的结果替换这份首测。

## 当前版本在同一批源码上的回归

共 359 个资源入口与 540 对入口和资源。读写分别计分，每个单元格依次列出**静态确认 / 额外命中的候选 / 未覆盖的已知正例**。候选需要实际操作依据。仅有字段声明、函数值传递、邻近同名项或模型意见均不能确认已执行。下表不假设调用者会继续消费返回值。

| 批次 | 读 | 写 | 已知负例上的额外候选读 / 写 |
| --- | ---: | ---: | ---: |
| 第一批 | 4 / 30 / 0 | 3 / 23 / 0 | 0 / 0 |
| 第二批 | 5 / 39 / 16 | 4 / 32 / 13 | 3 / 0 |
| 第三批 | 3 / 71 / 7 | 2 / 52 / 6 | 1 / 2 |
| 第四批 | 20 / 61 / 18 | 10 / 54 / 22 | 1 / 0 |
| 合计 | 32 / 201 / 41 | 19 / 161 / 41 | 5 / 2 |

- 已知读正例覆盖 **233/274**，写正例覆盖 **180/221**。其中只有 32 个读和 19 个写得到静态确认。已知负例为 243 个读、270 个写，错误静态确认均为 0。已知正例中的错误完整排除均为 0。仍有 82 个未覆盖的正例和 7 个额外候选。相对[上次回归](gate/evidence/generalization/regression/SHA256SUMS)，两处代码使用删除操作返回的成员存在性信息，本次均多报了候选读，沿用原始标注计分。
- 另有 17 个读和 14 个写未知，6 个读和 7 个写标注有分歧，28 个写属于初始化。它们不能当作已核实的负例。报告保留未计分的预测。具体规则见[独立判断](../compiler/test/generalization/independent/METHODS.md)与[计分实现](../compiler/test/generalization/outcomes.mjs)。
- 在显式消费生成器、迭代器等返回值的条件下，另有 8 个读、6 个写可作为候选。该条件单独列在报告中。操作位置、直接或间接路径、目标声明都可单独查验。一个入口有多个读写点时，命中资源不保证每个末端位置都正确。
- 第一批还包含 [266 个事件位置、23 个路由位置、59 条回调实参路径组合](../compiler/test/generalization/METHODS.md)。这 59 组来自 20 个不同的分派位置，同一位置可接收不同参数。本地事件目标覆盖 64/69，回调参数路径 48/49，路由处理函数定位 23/23。23 处注册都没有被认定为执行。事件写入目标仍有 35/89 个正例未覆盖和 3 个额外候选，路由写入目标有 5/8 个正例未覆盖。这些任务不并入资源分数。

### 哪些负例可以排除

原先的整入口口径要求整条搜索完整，能排除 53 个读、44 个写。新增的[逐声明审计](gate/evidence/generalization/architecture-v1/exclusions.json)对同一代事实执行 `effects --binding … --kind …`。先回放整入口预测，再核对入口与资源声明是否唯一，最后检查该方向的静态结论和开放位置。[实现](../compiler/test/generalization/exclusions.mjs)保留所有分母。解析失败、搜索截断、输入不一致或声明定位失败均不能提供新的排除依据。

| 已知负例 | 总数 | 多个声明 | 缺声明 | 唯一定位 | 完整排除 | 有候选 | 仍未知且无候选 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 读 | 243 | 83 | 1 | 159 | 32 | 4 | 123 |
| 写 | 270 | 100 | 1 | 169 | 26 | 0 | 143 |

全部 1,080 个方向中有 682 个可逐声明核对，398 个因声明不唯一或缺失而跳过。可核对的 328 个负例中，原先可完整排除 57 个，本次为 58 个。新增的 1 个读排除有独立的写方向依据。其余 40 个原先可排除的负例没有唯一声明，两种口径不可相加。已知正例未出现错误排除。保留未知、分歧和初始化各自的计数。

## 两路独立意见

每位分析者收到相同的未批准静态材料和各自的指令，看不到另一份回答。对每个项目按来源位置摘要选取分析请求，未将所有标注逐一交给模型。67 对请求中有 57 对与上轮的项目、版本、源码、位置、请求协议和上下文完全相同，复用其原始回答。其余 10 对由两个独立会话重新分析。没有使用远程模型 API，也没有人工批准。

[试分析](gate/evidence/generalization/architecture-v1/SHA256SUMS)得到 52 条部分建议、15 处弃权，完整建议和采纳数均为 0。意见一致不足以消除未绑定的实参、分支限制或缺失的存储依据。这批数据验证提议和保留不确定性的流程，不能证明模型在生产环境中的准确率。获批、撤回与重新分析另用[独立插件](../compiler/test/resource-coverage.test.mjs)和[跨阶段测试](../compiler/test/evidence-lifecycle.test.mjs)验证。

## 如何复现

安装[项目依赖](../README.md)后，在仓库根目录执行。归档模式只读仓库中的清单、独立标注与回答，不读取被测项目或调用模型。归档或完整运行会打印一个新的输出目录，其中的 `report.html` 可离线打开，`summary.json` 保留分组与逐仓库结果。

```sh
D=docs/gate/evidence/generalization/architecture-v1
(cd "$D" && sha256sum -c SHA256SUMS && sha256sum -c audit.sha256)
npm run test:generalization -- --archive
```

要在新环境重新预测，首次获取固定 Git 对象，之后可在本地检查。命令只读取抽样的源码，不运行这些项目的构建、安装脚本或应用。

```sh
npm run test:generalization -- --fetch --check
npm run test:generalization -- --check
```

默认四个镜像目录依次为 `output/unified/sources`、`unseen-sources`、`third-sources`、`fourth-sources`，后三个同在 `output/unified/` 下。可通过 `--root`、`--unseen-root`、`--third-root`、`--fourth-root` 分别指定。指定 `--out` 时须选新目录。`--check` 逐字节比较四批的原始预测、声明定位、请求、回答和复核结果，并用新事实重算逐声明审计。

独立留出组在架构第一版上的复测使用单独目录。以下命令取得四个固定提交、核对首测计分，再将当前复测与[复测归档](gate/evidence/generalization/architecture-v1/audit.sha256)比较。

```sh
D=docs/gate/evidence/release-holdout
A=docs/gate/evidence/generalization/architecture-v1/holdout
T=$(mktemp -d)
node "$D/recount.mjs" --root "$T/sources" --fetch > "$T/counts.json"
cmp "$D/counts.json" "$T/counts.json"
node compiler/test/generalization/predict.mjs --resourcesOnly --root "$T/sources" --data "$D" --deferred --operations --out "$T/predictions.json" --dump "$T/facts"
node compiler/test/generalization/metadata.mjs --resourcesOnly --root "$T/sources" --data "$D" --predictions "$T/predictions.json" --dump "$T/facts" --out "$T/metadata.json"
node compiler/test/generalization/exclusions.mjs --holdout "$T" --out "$T/exclusions.json"
for name in predictions metadata exclusions
do
  cmp "$A/$name.json" "$T/$name.json"
done
```

引擎变化后，先运行 `npm run test:generalization -- --prepare`。这一步只生成预测、元数据、请求和上下文，不输出评分或报告。两个角色分别只读各自的 `contexts/<role>/`。对新请求分别填写 `<批次>/<role>/NNN.json`，每份含 `id`、`contextDigest` 和符合[协议](ai-provider.md)的 `answer`。批次名为 `main`、`unseen`、`third`、`fourth`。使用 `--pairs 目录` 汇入两路回答。每个已提供的批次都必须包含全部编号，包括已核对复用的回答。仅缺省整个批次时才尝试从归档匹配原输入。只修改摘要会让旧回答失去可审计性。

## 再做盲测时

先冻结新项目的范围和排除条件，保存源码版本与枚举位置。独立于分析器枚举正例、负例、未覆盖的位置和可能的外部资源。将候选、目标身份、末端位置及路径类型分别打分，并保留对照引擎的原始结果。优先验证不同语言中同一种因果关系，例如把一次操作提取为助手函数、分开注册与触发、改变实际参数、增加独立等待或变更外部路由。修复时应验证同一证据在生成、查询、批准和失效各阶段的行为。
