# 命令、策略与复核

从仓库根目录运行以下示例。示例用 `CLI` 保存入口路径，`PROJECT` 指向待分析目录。也可以直接用 `npm run invaria --` 代替 `node "$CLI"`。

```sh
CLI="$PWD/compiler/cli.mjs"
PROJECT="$PWD/examples/market"
node "$CLI" sync --root "$PROJECT" --init-from-repo
node "$CLI" status --root "$PROJECT"
node "$CLI" route --help
node "$CLI" uncertainty resolve --describe
```

## 沿用 0.7.0 的状态库

已有 v3 库可以原地使用。只读查询保持旧库不变。首次成功写入会在同一事务中增加日志、配置和依赖索引等表。新项目第一次写入失败时，`status` 和 `history` 仍显示世代 0 和空历史。版本无法识别且已有数据的库会被拒绝。

更新工具后先做一次 `sync`，生成结构指纹和假设清单。旧裁决缺少绑定时的语法信息，会继续按原文摘要校验，重新裁决后才使用结构指纹。旧的逐条裁决历史仍可查，`history` 从升级后的第一笔写操作开始记录。

## 从 0.6.0 升级

1. 保留原项目、策略和旧状态的备份。在干净目录中用 Node.js 24 与 Python 3.12 安装[当前工具](../README.md)。已有旧版状态库不会被自动转换或覆盖。
2. 核查 `invaria.json` 的模块、实体、入口和静态签名声明。去除运行时校验字段，保留可由源码判定的约束。按上例执行 `sync --init-from-repo`，并用 `policy show` 确认已导入的策略。需要替换既有策略时显式使用 `policy import`。
3. 旧命令中的 `--sources` 改用 `--src`。查询以当前已提交的世代为准。地图和导航由源码生成，不需要手工编排。部署脚本请使用[新版门禁模板](gate/consumer.md)，更新报告名和退出码处理。旧评估格式与 v3 不直接混比。

## 快照和同步

- `sync` 首次默认扫描 `src`，以后沿用最近成功同步的根目录。`--src app,packages/core` 显式改选。`--full` 重新解析和链接，策略与裁决保留。`--ref REV` 把本地 Git 提交作为这次同步的源码。
- `watch --debounce-ms 100` 会复用支持常驻协议的解析器。首次同步后监听目录、`invaria.analysis.json` 和 `invaria.bindings.json`。每次成功同步向标准输出写一行 JSON。`Ctrl+C` 停止监听。架构策略和新业务裁决需要显式导入。
- `check` 同步并返回门禁结果。`--out output/report` 同时发布地图和报告。`export` 与 `render` 导出最近已提交的视图，不读取尚未同步的编辑。`--variant fast` 选择变体，否则导出全部变体。
- 选定源码必须是普通 UTF-8 文本文件。路径分段支持字母、数字、组合标记、下划线、点与短横线。跳过 `.git`、`.invaria`、`node_modules` 和 `__pycache__`。拒绝链接、二进制、目录重叠、超过 10,000 个文件或 64 MiB 的快照、单个超过 12 MiB 的源码。分析配置也计入快照限额，配置文件上限为 1 MiB。
- 插件运行失败或协议校验失败会回滚。合法返回的语法错误会出现在 `parseErrors` 和 `PARSE_ERROR` 诊断中，阻断检查，但仍能看到本代报告。

同步结果中的 `builds[].stats` 按变体报告实际运行的文件和链接键。`syntaxCutoff` 记录重解析后语法与导出都未变的文件，`exportsCutoff` 记录其他导出未变的文件。需要读取原文的外部插件仍可能运行。`durability.highest` 给出本轮最高变化等级，`verified`、`reused`、`recomputed` 统计选项和存根查询。`skippedFrameworkChecks` 表示依据读依赖可以直接复用的框架查询数。完整约定见[改造说明](architecture-0.7.md)。

## 把所有权写成规则

以下是一个最小策略，完整例子见 [TypeScript 样例](../examples/polyglot/typescript/invaria.json)。

```json
{
  "modules": {
    "orders": "src/orders",
    "catalog": "src/catalog",
    "inventory": "src/inventory",
    "ledger": "src/ledger"
  },
  "entities": {
    "stock": {
      "binding": "ledger#Stock",
      "owner": "inventory",
      "public": ["Reserve"]
    }
  }
}
```

`binding` 选择一个导出的状态或资源。可以写 `模块#名称` 或 `源码路径#导出名`。`owner` 指定哪个模块允许写，`public` 指定从外部可调用的入口。多个同名入口可写 `api.ts#Reserve` 指定所有者目录内的文件。模块名和实体名区分大小写。目录不得重叠，`src/*` 表示 `src` 的直属文件。实体必须绑定唯一资源。

| 规则 | 触发条件 |
| --- | --- |
| `OWNER_WRITE` | 所有者以外的模块写入受保护资源 |
| `PRIVATE_ENTRY` | 外部代码导入、引用或调用所有者的非公开入口 |
| `ENTRY_SCOPE` | 一个公开入口能写入它无权写的另一实体 |
| `DEPENDENCY` | 违反 `dependencies` 的模块约束或 `forbidImports` 的文件导入约束 |
| `LAYER` | 违反 `layers` 声明的自上而下依赖方向 |
| `CYCLE` | 在启用 `acyclic` 后发现跨模块依赖环 |
| `SIGNATURE`、`SIGNATURE_UNKNOWN` | 入口签名与声明不符，或无法取得签名 |

`--init-from-repo` 只在内部没有策略时引导一次。`policy import` 用文件或 `--policy` 对象替换当前声明，`policy show` 显示内部值。以下命令会改变目标项目的内部策略。`policy export` 默认替换目标项目根下的 `invaria.json`，也能写入单独的审阅文件。

```sh
node "$CLI" policy show --root "$PROJECT"
node "$CLI" policy set-module orders src/orders --root "$PROJECT"
node "$CLI" policy set-entity stock --owner inventory --binding ledger#stock --public reserve,release --root "$PROJECT"
node "$CLI" policy set-rule dependencies orderBoundary --value '{"from":["orders"],"deny":["ledger"]}' --root "$PROJECT"
node "$CLI" policy set-rule acyclic --value true --root "$PROJECT"
node "$CLI" policy set-rule uncertainty CROSS_BOUNDARY --value review --root "$PROJECT"
node "$CLI" policy export review-policy.json --root "$PROJECT"
```

`dependencies` 的每条规则使用 `from` 加一个 `deny` 或 `only` 名单。`layers` 值为按顺序列出所有模块的二维数组。`contracts` 是具名的 `{entity,entry,signature}` 对象。`forbidImports` 接受 `from`、`to` 的 glob 和可选 `except` 文件名单。`set-rule` 传 `--value null` 删除对应规则。

## 从入口查到源码

```sh
node "$CLI" find "同一订单重试" --root "$PROJECT"
node "$CLI" route stock reserve --root "$PROJECT"
node "$CLI" trace reserve stock --root "$PROJECT"
node "$CLI" refs stock --kind write --limit 5 --root "$PROJECT"
node "$CLI" impact stock --depth 3 --root "$PROJECT"
node "$CLI" search "stock.set" --root "$PROJECT"
node "$CLI" read src/inventory/balance.ts 6 --lines 8 --root "$PROJECT"
node "$CLI" capabilities --module inventory --root "$PROJECT"
node "$CLI" deps --module orders --root "$PROJECT"
node "$CLI" findings --action block --root "$PROJECT"
```

`find` 返回的 `routes` 项可直接作为 `route` 的入参。`route` 的 `items` 是入口到写入点的所有权路径。`externalSites` 统计其他模块的直接调用点，`incoming` 默认只展示其中第一个。使用 `--caller 文件路径` 或 `--caller 符号` 追踪指定调用方到入口的路径，使用 `refs` 分页查看其余位置。`trace` 只沿已确认调用前进，查询实体时必须以写入结束。`uncertainFrontiers` 给出仍需复核的位置。`refs --kind unknown` 和 `impact --possible` 可单独查询候选影响。`--locations` 在路线和文本检索中省略源码。

分页使用从 0 开始的 `offset`，默认每页 12 项，最多 50 项。下一次带上 `nextOffset` 和相同 `generationId`。世代变化会返回 `GENERATION_CHANGED`，需要从当前快照重新定位。行列从 1 开始，列以 UTF-16 编码单元计。`read` 默认一行，最多 100 行，长行返回局部片段并标记 `clipped`，可指定 `--column` 移动窗口。需要原始结构时可查询 `facts`、`model`、`projection`。

### 按操作区分路径

在上面的 market 示例中，`reserve` 经 `hold` 写入库存，经 `record` 写入回执。还可以核对同一份资源上的不同操作。

```sh
node "$CLI" effects reserve --kind write --root "$PROJECT"
node "$CLI" effects reserve --view possible --group-by operation --root "$PROJECT"
node "$CLI" effects reserve --view frontiers --root "$PROJECT"
node "$CLI" effects reserve --view deferred --root "$PROJECT"
node "$CLI" effects reserve --view assumptions --root "$PROJECT"
node "$CLI" callbacks --start reserve --view inputs --root "$PROJECT"
node "$CLI" callbacks --start reserve --view invocations --root "$PROJECT"
```

| `effects --view` | 回答的问题 |
| --- | --- |
| `confirmed`（默认） | 已有哪些静态或已采纳的读写路径？沿路径检查 `provenance` 可区分来源。 |
| `possible` | 哪些操作具有候选依据，仍需核实？无依据的同名目标不属于这组。 |
| `frontiers` | 哪些位置限制了结论？候选列表可包含其他调用者的输入。检查 `inputGaps` 和 `unboundInputs`，不能把它们全算给当前入口。 |
| `deferred` | 继续消费返回值后可能发生什么？仅创建生成器不执行其主体。 |
| `assumptions` | 当前入口依赖哪些裁决，包括排除的疑点？ |

`truth` 回答已确认的路径中是否存在匹配项，`staticTruth` 只采信静态关系。即使切换视图或翻页，这两个值也保持相同含义。存在见证时可同时得到 `truth=true` 和 `complete=false`。没有见证且仍有相关未决点时返回 `unknown`。确定不存在静态路径还要求 `staticComplete=true`。候选和延迟查询另看 `possibleTruncated`、`deferredTruncated`。

默认按资源和读写方向归组。加 `--group-by operation` 区分不同操作位置和操作数，使用 `--binding` 和 `--kind read` 或 `--kind write` 限定目标，深度上限为 64。跨查询可传 `--generation-id` 固定已读世代。`callbacks [目标]` 的两种视图分别查传入的函数值与开放的调用位置。注册和传参本身不能证明调用。

同时限定声明和方向时，`effects` 可以证明某些未决点与这个问题无关。用 `--view frontiers` 核查每行的 `exclusion`。其 `binding` 和 `kind` 指明该操作数实际涉及的声明与方向。顶层 `exclusions.byReason` 按以下理由计数。没有此类证据时省略该字段。

| 理由 | 检查范围 |
| --- | --- |
| `direction` | 单个操作数只可能读或只可能写，查询的是另一方向 |
| `storage-domain` | 内存状态和文件系统对象属于不同的存储空间 |
| `distinct-field` | 同一文件内同一所属类型上两个不同的标量字段 |

原始 `counts.frontiers` 和复核状态不变。若一次更新另有旧值读，须分别检查读写。只有方法名、开放派发、路径截断或其他缺口时，不能仅凭找不到路径给出否定结论。任何依赖裁决的完整结论都仍会保留假设。见[可直接运行的示例](architecture-v1.md#运行三语言示例)。

保护存储时先从 `facts` 查找声明。保存路径的变量、文件和目录是不同的对象。使用 `bindingMode: "location"` 时，`binding` 必须用完整声明 ID 指向带 `slot` 的 `state`（包括值、集合和文件槽），或带 `location` 的 `resource`。不能使用短名称或指向其他声明的导出别名。一个文件位置示例是事实中的 `src/port.ts#Driver.path::file`。不能从任意字符串或相同的主机名推出所有者和物理路径。

## 门禁通过依赖哪些假设

```sh
node "$CLI" assumptions --root "$PROJECT"
node "$CLI" assumptions --root "$PROJECT" --actor ai
node "$CLI" assumptions --root "$PROJECT" --rule OWNER_WRITE --entity stock
```

- `verdict` 按策略给出 `pass`、`review` 或 `blocked`。告警可放行，待复核的关键位置也能阻断。因此无法仅从门禁动作推断证据是否充分。
- `truth` 和 `staticTruth` 是取值为 `"true"`、`"false"`、`"unknown"` 的字符串。前者采用当前有效裁决，后者要求独立的静态证据。对规则，真表示符合该规则，假表示有违规证据。对 `trace` 和指定入口的 `route`，真表示找到路径，假表示在已建模范围内排除了路径。遇到分析缺口或搜索深度截断时，未找到路径也可能是未知。
- `assumptions` 的顶层结论和 `summary` 始终汇总当前变体。过滤器限定分页返回的 `items`，指定规则或实体时另有 `rules` 给出对应结论。清单中的裁决包含来源，可用位置 ID 调用 `uncertainty inspect`。解析或绑定缺口使用诊断 ID，可用 `explain` 追溯。
- 在 `model.reasoning.rules`、路径和诊断中，`assumptions` 保存这些 ID。有效裁决计入 `ai` 或 `human`，过期、转人工和待审项不计为有效裁决。盲区和待审计数可以重叠，`inactive` 是 `blindSpots` 的子集。

## 复用业务约束

将已核对的上游检查、常量、注册表或配置文件写进 `invaria.bindings.json`。用 `bindings preview` 核对所有匹配位置，`bindings import` 显式采纳。只覆盖部分情况时用默认的 `partial`。仅当 `complete: true` 且与原疑点相容时，模型才采用补充调用、读取或写入。两者共用下文的历史、权限和重验机制。业务约束变化时还会报告 `binding-changed` 或 `business-evidence-changed`。

过期后先核查最新预览，执行 `bindings import --generation-id "$GEN" --review-digest "$DIGEST"`。两个参数来自同一次预览。完整示例、字段说明和风险边界见[业务绑定指南](business-bindings.md)与[真实业务验证](business-validation.md)。

### 可选的 AI 辅助分析

初次调用前请阅读[模型配置、源码范围和传输说明](ai-provider.md)。以下命令在目标项目的根目录运行。两个分析者在互不共享答案的会话中查看同一处静态证据。

| 命令 | 用途 |
| --- | --- |
| `bindings context --scope CROSS_BOUNDARY --effect may-write` | 从已同步的世代查看即将分析的源码片段、候选和截断标志，不请求模型 |
| `bindings generate --ids ID1,ID2 --dry-run` | 只查看两份回答和对比结果，会请求模型，无配置写入 |
| `bindings generate --limit 8 --concurrency 2` | 同时处理两个位置，把可用建议合并到业务配置中 |
| `bindings reviews [ID]` | 查看最近一次分析的世代、两份意见、对比结果或错误代码 |
| `bindings preview --binding-ids ID1,ID2` | 按声明 ID 选择待批准项。导入时使用相同的选择，以及本次预览的世代与摘要 |
| `sync --reanalyze`、`check --reanalyze`、`watch --reanalyze` | 静态同步后，重新分析已变化的业务依据。生成结果需要重新批准 |

模型功能默认关闭。普通 `sync`、`check`、`watch` 和 `pr` 可以在没有模型或密钥的环境中继续重验旧裁决。显式重分析不能与 `--ref` 一起使用。

从交接版本升级后，先运行普通 `sync`，核对过期项和 `bindings context --stale-only` 中的队列。旧库中没有发布声明的意见可能缺少本地依据摘要，下次显式重分析时可能需要重新处理一次。文件存储等新依据也可能使已批准写入失效。重新生成、还原源码都不会自动恢复旧批准。见[重分析说明](ai-provider.md)。

## 从待复核到裁决

```sh
PROJECT="$PWD/examples/review"
node "$CLI" sync --root "$PROJECT" --init-from-repo
node "$CLI" uncertainties --scope CRITICAL_PROTECTED --status pending --root "$PROJECT"
```

选取返回的一条 `id`，用 `uncertainty inspect` 查看原因、候选、包围代码、上下游、受保护边界与最近历史。`op uncertainty.inspect` 指向同一公开命令。`candidateSetClosed` 表示是否能穷尽候选，不能据此推断某一个候选必然被调用。

单次检查最多展示 16 个候选。若返回 `uncertainty.evidence.nextOffset`，再次调用 `uncertainty inspect` 并传入 `--offset` 和同一 `--generation-id`。地图里也可以点“查看更多候选”。规则与可能影响查询使用已收集的全部候选。

```sh
node "$CLI" uncertainty inspect "$ID" --root "$PROJECT"
node "$CLI" uncertainty escalate "$ID" --rationale "需要确认允许的动作清单" --root "$PROJECT"
node "$CLI" uncertainty history "$ID" --root "$PROJECT"
```

上例的 `Submit` 接收一个动作名，静态分析无法确定调用 `Publish` 还是 `Save`。只有在额外证据能证实调用方限定为 `Publish` 时，才应给出下面的裁决。将 `ID` 设为上一段的条目标识，`GEN` 设为转交后重新检查得到的 `generationId`。每次裁决都会推进世代。这个例子中的依据是演示假设。

```sh
node "$CLI" uncertainty inspect "$ID" --root "$PROJECT"
node "$CLI" uncertainty resolve "$ID" --to 'src/publishing/api.ts#Publish' \
  --generation-id "$GEN" --rationale "演示，假设调用者限定为 Publish" --root "$PROJECT"
node "$CLI" trace Submit documents --root "$PROJECT"
```

| 动作 | 用法和后果 |
| --- | --- |
| `resolve` | 用 `--to 文件#函数` 补充调用，或 `--binding 文件#资源 --kind write` 补充读写。也可传 `--supplemental-facts` JSON。每条边的 `from` 必须等于原位置的 `enclosing` |
| `dismiss` | 说明无害或超出分析范围的理由。不会新建调用或写入 |
| `confirm-risk` | 确认隐患，产生阻断性 `CONFIRMED_RISK` |
| `escalate` | 转交人工。处于该状态时，只有人工可以继续处理 |
| `reopen` | 撤销当前处理效果，重新进入 `pending`，旧记录保留在历史中 |

每个动作都要求 `--rationale`。可带 `--actor-id`、`--confidence high`、`--generation-id`、`--code-digest` 和 `--ast-digest`。建议总携带检查时读到的世代。原文摘要可以拒绝期间发生的文本编辑，语法摘要仅检查结构，无法单独覆盖候选或依赖变化。CLI 默认为 `human`，可显式选 `--actor ai`。MCP 始终归因于 `ai`。来源字段用于追踪，不能充当身份认证。

`resolved` 的补充边参与正常规则检查，因此指向私有函数或越权写入仍会阻断。新裁决优先绑定 `astDigest`。普通注释、空白和整段移动一般只刷新坐标和原文摘要。字符串内空格、影响返回值的换行和 Python 语句块缩进仍参与判定。缺少可信语法树时保守地使用 `codeDigest`。

当包围结构、直接依赖、候选或补充目标发生相关变化时，原结论置为 `stale`，补充边停止生效。`staleReason` 分别为 `code-changed`、`dependency-changed` 或 `evidence-changed`。已消失的条目只保留历史，恢复相同源码不会自动恢复失效的裁决。条件编译的不同变体分别处理。

默认 `CRITICAL_PROTECTED` 阻断，`CROSS_BOUNDARY` 要求复核，`INTERNAL_CONTAINED` 和 `INACTIVE_OR_UNMODELED` 告警。`coverage` 给出分布、启用插件、盲区和解析错误。`explain ID` 展示单条诊断。

## 查看写入历史、撤销和导出

```sh
node "$CLI" history --root "$PROJECT" --limit 10
node "$CLI" policy export review-policy.json --root "$PROJECT"
node "$CLI" resolutions export review-resolutions.json --root "$PROJECT"
```

`history` 倒序按命令分页，每页默认 12 条，最多 100 条。命令包含 `id`、`generationId`、执行者、输入、时间和前后状态摘要。`steps` 给出每个写操作的序号、`opId` 和摘要。失败事务不留半条命令。导出报告也会留痕，世代可以不变。状态摘要保留插件配置中路径映射的顺序，可用于核对变更，无法认证身份。请求参数和裁决理由可能含敏感信息。

`undo` 选择最近一条 `reversible: true` 且没有 `undoneBy` 的命令。可传入它的数字 ID 和当前世代做并发检查。下面在临时项目里验证一次撤销。

```sh
TMP="$(mktemp -d)"
cp -R examples/market/src "$TMP/"
node "$CLI" sync --root "$TMP"
node "$CLI" policy set-rule acyclic --value true --root "$TMP"
node "$CLI" history --root "$TMP" --limit 1
node "$CLI" undo 2 --generation-id 2 --root "$TMP"
node "$CLI" history --root "$TMP"
```

- 撤销恢复最近一次策略、裁决或插件注册变更，再重验并提交。撤销记录带 `undoOf`，原记录显示 `undoneBy`。不能跳过较新的可逆变更。AI 无法撤销人工写入。
- 策略与裁决复用已提交事实。撤销插件变更按最近提交的源码和分析参数重新分析，仍需可信插件文件可用。撤销失败会回滚数据库。工作区源码、已发布文件和插件的外部副作用不在恢复范围内。
- 撤销安装时，若只有被移除的插件使用某个分析配置段，内部快照会省略该段并在 `change.omittedProfile` 中返回名称。其他插件共用的配置段保留。工作区的 `invaria.analysis.json` 不会被改写。下次同步仍严格校验文件，如有已失效的配置段，请在同步前移除或重新安装相应插件。
- `policy export` 默认写入 `invaria.json`。`resolutions export` 默认写入 `invaria.resolutions.json`，包含当前非 `pending` 记录和状态，含已过期、已转人工的记录。两者都可显式指定其他文件。先核对目标和内容再加入 Git。同步不会自动采纳导出的裁决。
- 在新环境同步对应版本后，用 `resolutions import [FILE]` 显式恢复可信归档。`--ref REV` 从指定 Git 版本读取归档，始终以已同步的世代核对代码和业务依据。已过期的项跳过，未知或冲突的有效裁决会使整批回滚。早期归档缺少内容摘要时需从原状态重新导出。两种批量导入都可用 `undo` 撤销。

## Git 对照和导出

```sh
node "$CLI" pr --root "$PROJECT" --base HEAD --head WORKTREE --out output/pr
node "$CLI" export --root "$PROJECT" --out output/analysis
node "$CLI" render --root "$PROJECT" --out output/map.html
```

`pr` 适用于已有提交、能在给定版本找到对应源码的 Git 项目。`--head` 默认是 `HEAD`。基准与候选共用当前内部策略和基准提交的分析配置，分别输出违规增删、疑点增删、风险升级和裁决过期。命令不会检出候选、覆盖内部策略或修改当前世代。运行前请确认 `policy show` 返回的策略可信。尚未导入时 `policySource` 为 `inferred`，不会自动启用仓库中的保护规则。

`review.head.verdict` 给出候选代码的结果，`review.policy` 单列仓库策略、分析配置、业务绑定和默认裁决归档的变动。两侧按各自版本的业务依据重验内部裁决，提案中的新声明或归档不会自动生效。代码通过但配置改变时，总体 `verdict` 为 `review`。原规则仍能阻断越权写入。`pass` 和 `review` 退出码为 0，`blocked` 为 1，命令失败为 2。CI 通过 `review` 字段和独立审批区分放行与待审。

报告目录包含 `index.html`、`model.json`、`report.md`、`report.sarif`。指定文件后缀可只导出一种。`pr --prefix services/api` 能为 SARIF 位置加上相对仓库根目录的项目前缀。请把报告写到扫描目录和内部状态之外。

## MCP

在本地客户端使用以下配置，将路径改成绝对路径。服务在标准输入输出上一行传输一个 JSON-RPC 消息，根目录在启动时固定。

```json
{
  "mcpServers": {
    "invaria": {
      "command": "node",
      "args": ["/path/to/Invaria/integrations/mcp/server.mjs", "--root", "/path/to/project"]
    }
  }
}
```

客户端通过 `tools/list` 获取命令、参数和读写提示。`tools/call` 的 `arguments` 使用驼峰字段名，与 CLI 的 `--input` 一致。先运行 `invaria_sync` 或从 CLI 同步，之后每次读取都能看到最新已提交的世代。`invaria_watch` 在当前会话订阅同步通知，关闭会话停止监听并释放工作进程。`invaria_assumptions`、`invaria_history`、`invaria_undo` 和 `invaria_resolutions_export` 复用 CLI 的操作与权限检查。返回的源码、注释和插件文本都属于待分析数据。具备写入工具的客户端有能力变更策略、裁决和插件，只向可信客户端开放。
