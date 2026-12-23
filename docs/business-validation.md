# 用 Saleor 验证业务绑定

本页保留 P0（`59af3a5`）的手工配置实验。P1 增加了 Django 静态规则，复跑时的疑点总数可能减少。另见[原始 223 处写入疑点的 AI 独立复核](saleor-ai.md)，两组样本和指标分母不同。

P1 回归时，3 个文件的疑点从 440 降至 435，146 个文件从 6,400 降至 6,393。三个文件里减少的五处分别是三处 `select_for_update`、一处 `select_related` 和一处 `using`。原有 17 条静态调用和 21 条访问均保留，另识别出 11 条求值读取。两组的完整裁决、部分候选和失效数同下方 P0 记录。上游库存修复的 76 文件回放仍保留全部 10 项裁决，增量事实与全量一致。

在 [Saleor 固定提交 b53cd68](https://github.com/saleor/saleor/tree/b53cd6818e1bfa31037f27285a248bd89aa1dd06) 的三个业务目录中，7 条配置命中 12 个位置。9 个位置补入 13 条调用关系，另外 3 个只提供候选。把库存管理器改指另一种查询集后，10 个相关裁决全部过期，Stripe 的 5 条调用和 GraphQL 的候选继续有效。两组检查的门禁结论均为 `review`。

当前按来源分别计数。[三文件验收](../compiler/test/validate-business.mjs)锁定原队列的 435 条位置及表达式，另核对 6 个值操作与 7 个没有确定生产者的恢复执行点，共 448 条。146 文件实验共 6,559 条，其中原分类队列 6,407 条、值操作 138 条、恢复执行点 14 条。模拟采纳 9 个完整、3 个部分裁决。无关修改撤回 0 个，管理器变化撤回 10 个，源码恢复后自动重新生效 0 个。下方 P0 和 P1 记录仍使用各自的历史口径。

## 复现

在已安装 Invaria 依赖的仓库根目录运行。离线用例校验[源码和许可的摘要](../compiler/test/saleor/sources.json)，通过 CLI 分析随仓库提供的三个 Python 文件。

```sh
npm run test:business
```

扩展用例需要一个含固定提交的本地 Saleor Git 库。可以直接提供已有路径，也可以只获取该提交。

```sh
SALEOR=$(mktemp -d)
git init -q "$SALEOR"
git -C "$SALEOR" fetch --depth=1 https://github.com/saleor/saleor.git b53cd6818e1bfa31037f27285a248bd89aa1dd06
npm run test:business -- --saleor "$SALEOR"
```

复现库存修复 #19876 的历史回放时，需要另外两个提交。已有这两份 Git 对象的仓库可直接执行最后一条命令。

```sh
git -C "$SALEOR" fetch --depth=2 https://github.com/saleor/saleor.git 62c1fd378587345ab245bc242baf52456cde7f51
npm run test:business -- --saleor "$SALEOR" --history
```

[验证脚本](../compiler/test/validate-business.mjs) 只读取指定版本的 Git 对象，在临时副本里执行预览、裁决导入、查询、Git 差异检查和源码改动。它不安装或运行业务代码，也不改动本地 Saleor 库。扩展用例取 `saleor/warehouse`、`saleor/graphql/meta`、`saleor/payment/gateways/stripe` 下全部 Python 文件，包含测试和迁移。两组样本范围不同，均未扫描整个 Saleor 仓库。

## 测量结果

| 观察项 | 离线样本 | 扩展样本 |
| --- | ---: | ---: |
| Python 文件数 | 3 | 146 |
| 解析错误 | 0 | 0 |
| 配置条目数 | 5 | 7 |
| 原始疑点总数 | 440 | 6,400 |
| 完整裁决 / 部分裁决 | 8 / 2 | 9 / 3 |
| 调用关系数，导入前 → 导入后 | 17 → 25 | 873 → 886 |
| 同文件无关改动后过期 | 0 | 0 |
| 只改库存管理器后过期 | 10 | 10 |
| 失效后调用关系数 | 17 | 878 |
| 还原源码后自动恢复的裁决 | 0 | 0 |
| 导出裁决文件大小（字节） | 14,729 | 18,730 |

原始静态事实的 `factsSha` 在导入前后保持不变。表中调用数包含已采纳的目标，每个目标计一条，同一分派点可有多个可达分支。一个事件只会选择其中一个处理函数。配置只覆盖列出的疑点，不能据此推算整库准确率。可对照[验证记录](gate/evidence/business-saleor.json)和[配置说明](business-bindings.md)。

## 扩大到主包的 1,145 个 Python 文件

另从同一提交的 `saleor/` 下选取全部 `.py` 文件，排除路径中的 `test/`、`tests/` 和 `migrations/`。这次用 CLI 和 MCP 共用的命令总线，输入共 7,281,277 字节。7 条配置在更大的源码范围内仍唯一匹配 12 个位置。三个阶段都保留 27,186 个原始疑点，门禁均为 `review`，静态结论均为 `unknown`。

| 阶段 | 模型调用数 | 诊断数 | 完整裁决 | 仅候选 | 已过期 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 同步后 | 6,083 | 27,186 | 0 | 0 | 0 |
| 批准后 | 6,096 | 27,177 | 9 | 3 | 0 |
| 仅替换库存管理器 | 6,088 | 27,185 | 1 | 1 | 10 |

<details>
<summary>在 Invaria 仓库根目录复现主包检查，沿用上文的 SALEOR 路径</summary>

```sh
SALEOR="$SALEOR" node --max-old-space-size=8192 --input-type=module <<'JS'
import fs from 'node:fs'
import {execFileSync} from 'node:child_process'
import {bus} from './compiler/commands/index.mjs'
import {gitFiles} from './compiler/core/snapshot.mjs'
import {fixture} from './compiler/test/helpers.mjs'
const read = name => JSON.parse(fs.readFileSync(name))
const {ref} = read('compiler/test/saleor/sources.json')
const dir = process.env.SALEOR
const names = execFileSync('git',['-C',dir,'ls-tree','-r','--name-only','-z',ref,'--','saleor'],
  {encoding:'utf8'}).split('\0').filter(f=>f.endsWith('.py') && !/\/(tests?|migrations)\//.test(f))
const {entries} = gitFiles(dir,ref,names,file=>file.endsWith('.py'))
const files = Object.fromEntries(entries.map(([name,bytes])=>[name,bytes.toString()]))
const config = read('examples/business-saleor/invaria.bindings.json')
config.bindings.push(...read('examples/business-saleor/dispatch.json').bindings)
await fixture({...files,'invaria.bindings.json':config},async(root,put)=>{
  const run = (name,args={})=>bus.dispatch(name,args,{root})
  const before = await run('sync',{src:'saleor'})
  const {reviewDigest,generationId} = await run('bindings preview')
  const approved = await run('bindings import',{reviewDigest,generationId,actor:'ai',actorId:'saleor-demo'})
  const model = 'saleor/warehouse/models.py'
  put({[model]:files[model].replace('StockManager = models.Manager.from_queryset(StockQuerySet)',
    'StockManager = models.Manager.from_queryset(WarehouseQueryset)')})
  const changed = await run('sync')
  console.log(entries.length,before.factsSha===approved.factsSha,changed.stale.length)
  for (const {builds:[b]} of [before,approved,changed])
    console.log(b.verdict,b.calls,b.uncertainties,b.bindings)
})
JS
```

</details>

## 哪些业务依据足以补充调用

- [库存配置](../examples/business-saleor/invaria.bindings.json) 根据 [StockManager 和 Stock.objects 的定义](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/warehouse/models.py#L524-L535)，将 [四个库存查询方法](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/warehouse/models.py#L454-L521) 中的 8 次 `self` 调用关联到具体方法。前提是接收者使用原始 `StockQuerySet` 实现，无子类覆盖或运行时替换。对 [allocate_stocks 的两个 ORM 入口](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/warehouse/management.py#L134-L145)，方法名不足以排除框架写入等副作用，因此仅提供候选。
- [扩展配置](../examples/business-saleor/dispatch.json) 复核 [Stripe 的局部字典和成员检查](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/payment/gateways/stripe/webhooks.py#L83-L100)。六个事件对应五个处理函数，失败和取消共用一个。
- 对 [GraphQL 元数据回调](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/graphql/meta/mutations/base.py#L313-L317)，[注册表](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/graphql/meta/extra_methods.py#L106-L121) 包含 14 个类型。示例只核对了 `Checkout` 和 `Order`，故保留 `partial`。脚本把扩展配置合并到临时根目录的 `invaria.bindings.json`，工具不会自动发现 `dispatch.json`。

## 核对结果和边界

1. 仅放入配置并执行 `sync` 时，`StockQuerySet.for_channel_or_country` 到 `for_channel` 的路径为 `unknown`。执行 `bindings preview` 并显式导入后，`trace` 返回 `truth=true`、`staticTruth=unknown`，可追溯到 `stock-channel-only` 和原疑点 ID。部分裁决能在 `refs --kind unknown` 中查询，库存候选也出现在 `impact --possible` 中，相应路径仍为 `unknown`。
2. 用 `resolutions export` 导出的文件和同一份配置，在第二个没有状态库的临时 Git 仓库中先同步，再显式执行 `resolutions import`。两组裁决逐项一致。只改管理器时，`pr` 在 `resolutionsBecameStale` 中预报 10 个位置，已保存的世代和路径保持不变。
3. 在副本中将 `WarehouseQueryset.for_channel` 的排序反转，无裁决过期。随后只把 `StockManager` 的 `from_queryset(StockQuerySet)` 改为 `from_queryset(WarehouseQueryset)`。10 个位置的源码、语法和原有依赖摘要都未改变，但 `sync` 报告 `business-evidence-changed`。已确认的库存路径回到 `unknown`，候选也从查询中撤回。还原文件并全量同步后仍须复核。两次编辑均为本地受控实验。
4. 离线用例在独立副本对同一位置 `unc_4c2622f0c95e9ce0` 仅用 `uncertainty resolve` 指定 `for_channel`，没有声明管理器依据。相同的管理器变更后，该裁决仍为 `resolved`，对应脚本返回的 `withoutEvidence`。这个差异说明有必要显式记录业务依据。

## 额外复核

以下两组是独立复核，未计入上表。

- 回放 [Saleor #19876 的实际库存修复](https://github.com/saleor/saleor/commit/62c1fd378587345ab245bc242baf52456cde7f51) 时，先在父提交 `e6f8775` 的 `saleor/warehouse` 下分析 76 个 Python 文件并导入 5 条库存配置。切换到 `62c1fd3` 后，只有 `availability.py` 和 `tests/test_stock_availability.py` 变动。10 个裁决全部保留，增量同步与全量同步的静态事实摘要一致。
- 扩展样本中，删除 `stock-channel-only` 会让 PR 要求审批，并标记 4 个位置为 `binding-changed`。在已同步管理器变更的新副本里导入原始裁决，整批 12 条均被拒绝。另一次实验中，文件中已明确标记过期的 2 条被跳过，其余 10 条可导入、重复核验和整体撤销。

## 业务依据选多大

离线样本另做了两组对照，说明依据粒度会同时影响多余复核和漏报。

- 配置引用整个 `#Stock` 类。只改 `Stock.increase_stock` 中的数量计算，管理器和查询方法均未变，10 条裁决也会保守过期。
- 在类外的文件末尾追加 `Stock.objects = WarehouseManager()`，10 条裁决均未过期。这种运行时重绑定超出了示例假设，未改变已声明的符号。将 `saleor/warehouse/models.py` 整份文件加到 `evidence` 后，相同改动可以触发复核，代价是文件内其他改动也会触发复核。

示例按推断策略运行，未另设受保护实体。导入者标记为 `ai / saleor-demo`，演示数据未经 Saleor 项目方背书。工具只能跟踪分析范围内可见的依赖和声明的依据。未纳入快照的部署配置、外部服务状态和运行时替换需要另行核对。
