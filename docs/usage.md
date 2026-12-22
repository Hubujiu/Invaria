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

## 从 0.6.0 升级

1. 保留原项目、策略和旧状态的备份。在干净目录中用 Node.js 24 与 Python 3.12 安装[当前工具](../README.md)。已有旧版状态库不会被自动转换或覆盖。
2. 核查 `invaria.json` 的模块、实体、入口和静态签名声明。去除运行时校验字段，保留可由源码判定的约束。按上例执行 `sync --init-from-repo`，并用 `policy show` 确认已导入的策略。需要替换既有策略时显式使用 `policy import`。
3. 旧命令中的 `--sources` 改用 `--src`。查询以当前已提交的世代为准。地图和导航由源码生成，不需要手工编排。部署脚本请使用[新版门禁模板](gate/consumer.md)，更新报告名和退出码处理。旧评估格式与 v3 不直接混比。

## 快照和同步

- `sync` 首次默认扫描 `src`，以后沿用最近成功同步的根目录。`--src app,packages/core` 显式改选。`--full` 重新解析和链接，策略与裁决保留。`--ref REV` 把本地 Git 提交作为这次同步的源码。
- `watch --debounce-ms 100` 首次同步后监听目录和 `invaria.analysis.json`。每次成功同步向标准输出写一行 JSON。`Ctrl+C` 停止监听。`invaria.json` 的改动需要显式导入。
- `check` 同步并返回门禁结果。`--out output/report` 同时发布地图和报告。`export` 与 `render` 导出最近已提交的视图，不读取尚未同步的编辑。`--variant fast` 选择变体，否则导出全部变体。
- 选定源码必须是普通 UTF-8 文本文件。路径分段支持字母、数字、组合标记、下划线、点与短横线。跳过 `.git`、`.invaria`、`node_modules` 和 `__pycache__`。拒绝链接、二进制、目录重叠、超过 10,000 个文件或 64 MiB 的快照、单个超过 12 MiB 的源码。分析配置也计入快照限额，配置文件上限为 1 MiB。
- 插件运行失败或协议校验失败会回滚。合法返回的语法错误会出现在 `parseErrors` 和 `PARSE_ERROR` 诊断中，阻断检查，但仍能看到本代报告。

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

每个动作都要求 `--rationale`。可带 `--actor-id`、`--confidence high`、`--generation-id` 和 `--code-digest`。建议写入时总携带检查时读到的世代。CLI 默认为 `human`，可显式选 `--actor ai`。MCP 始终归因于 `ai`。来源字段用于追踪，不能充当身份认证。

`resolved` 的补充边参与正常规则检查，因此指向私有函数或越权写入仍会阻断。包围代码、候选或已补充目标的关键声明变化后，原结论置为 `stale`，补充边停止生效。已从源码消失的条目只保留历史。条件编译的不同变体分别处理。

默认 `CRITICAL_PROTECTED` 阻断，`CROSS_BOUNDARY` 要求复核，`INTERNAL_CONTAINED` 和 `INACTIVE_OR_UNMODELED` 告警。`coverage` 给出分布、启用插件、盲区和解析错误。`explain ID` 展示单条诊断。

## Git 对照和导出

```sh
node "$CLI" pr --root "$PROJECT" --base HEAD --head WORKTREE --out output/pr
node "$CLI" export --root "$PROJECT" --out output/analysis
node "$CLI" render --root "$PROJECT" --out output/map.html
```

`pr` 适用于已有提交、能在给定版本找到对应源码的 Git 项目。`--head` 默认是 `HEAD`。基准与候选共用当前内部策略和基准提交的分析配置，分别输出违规增删、疑点增删、风险升级和裁决过期。命令不会检出候选、覆盖内部策略或修改当前世代。运行前请确认 `policy show` 返回的策略可信。尚未导入时 `policySource` 为 `inferred`，不会自动启用仓库中的保护规则。

`review.head.verdict` 给出候选代码的结果，`review.policy` 单列仓库策略与分析配置的变动。代码通过但配置改变时，总体 `verdict` 为 `review`。原规则仍能阻断越权写入。`pass` 和 `review` 退出码为 0，`blocked` 为 1，命令失败为 2。CI 通过 `review` 字段和独立审批区分放行与待审。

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

客户端通过 `tools/list` 获取命令、参数和读写提示。`tools/call` 的 `arguments` 使用驼峰字段名，与 CLI 的 `--input` 一致。先运行 `invaria_sync` 或从 CLI 同步，之后每次读取都能看到最新已提交的世代。`invaria_watch` 在当前会话订阅同步通知，关闭会话停止监听。返回的源码、注释和插件文本都属于待分析数据。具备写入工具的客户端有能力变更策略、裁决和插件，只向可信客户端开放。
