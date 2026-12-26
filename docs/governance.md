# 从业务问题到架构检查

[操作手册](usage.md) · [取证与复核](semantics.md) · [独立评测](evaluation/m3.md) · [升级与兼容](../HANDOFF.md)

运行 `npm run demo:m3` 可以在临时 Git 仓库里看到订单预占库存的整个过程。`npm run demo:m3 -- --out /已有目录/新目录` 另存两份报告、提议版本证据和 SARIF。演示预置了业务判断，仅用临时身份跑通协议。真实项目由外部 Agent 分析，不同的授权持有人独立复核。工具不会调用模型或运行目标项目。

## 一份状态，三种职责

```mermaid
flowchart TD
  repo["工作树或固定 Git 对象"] --> sync["sync / watch · 清点、哈希与增量解析"]
  trust["仓库外的策略、模块、身份与必检变体"] --> sync
  sync --> index["SQLite · 代码代 g / 知识修订 k / 视图 view"]
  index --> tasks["L2 · 缺口、任务与精确切片"]
  tasks --> agent["外部 Agent · 分析条件与反例"]
  agent --> review["签署提案 · 独立复核与补证"]
  review --> index
  index --> rules["L1 · 结构与当前可采信写入"]
  rules --> gate["check / pr · 通过、违规、未知"]
  index --> views["L3 · 业务记录、路径与四类图"]
  rules --> views
  views --> handoff["下一会话 / Markdown / SARIF"]
  index --> impact["变更或撤权 · 确定变化与可能影响"]
  impact --> tasks
  index --> archive["签审包与独立固定的摘要"]
  archive --> rebuild["新目录 · 重新索引、验签与核对证据"]
  rebuild --> index
```

- **L1** 按规则输出 `staticTruth`、`truth`、`witnesses` 和 `gaps`。已证反例优先，剩余未知仍可见。无受信规则、范围为空或相关证据不全时不能通过。
- **L2** 索引覆盖和语义完成度分别报告。任务可由策略分派，也可由分析者按业务问题登记。证据校验只说明位置、内容、适用版本与签审记录可核实。实际业务含义需要独立判断。
- **L3** 视图绑定代码、策略和知识状态。同一轮读操作固定 `--view`。出现 `VIEW_CHANGED` 时重新检查输入与结论。`as-of` 表示上次发布的视图，不能用它证明工作树仍然合规。

## 让库存模块只暴露公共入口

下面从工具仓库根目录操作，先按 [README](../README.md) 安装依赖。这里的示例策略由本地操作者明确创建。示例只启用结构规则，便于检查一组可以闭合的约束。

```bash
umask 077
work=$(mktemp -d)
repo=$PWD/examples/market
policy=$work/approved.json
cat > "$policy" <<'POLICY'
{
  "schema":4,
  "domain":"src/**",
  "modules":{
    "store":"src/store", "orders":"src/orders", "payments":"src/payments",
    "inventory":"src/inventory", "catalog":"src/catalog", "ledger":"src/ledger"
  },
  "requiredVariants":["default","mobile"],
  "variants":{
    "default":{"aliases":{"@inventory":"src/inventory/index.ts"}},
    "mobile":{"aliases":{"@inventory":"src/inventory/index.ts"}}
  },
  "forbidImports":{"ordersNoLedger":{"from":"src/orders/**","to":"src/ledger/**"}},
  "rules":[
    {"id":"publicStock","kind":"entrypoints","module":"inventory","paths":["src/inventory/index.ts"]},
    {"id":"orderLayers","kind":"layers","order":[["ledger"],["inventory","catalog","payments"],["orders"],["store"]]},
    {"id":"inventoryDirection","kind":"forbidDependency","from":"inventory","to":"orders"},
    {"id":"acyclic","kind":"noCycles"},
    {"id":"stockDependencies","kind":"onlyImports","from":"src/inventory/**","allow":["src/ledger/**","src/inventory/**"]}
  ]
}
POLICY
market() {
  node src/cli.mjs "$@" --root "$repo" --state "$work/state"
}
node src/cli.mjs policy validate --root "$repo" --policy "$policy"
market sync --policy "$policy"
market check > "$work/check.json"
view=$(node -p 'require(process.argv[1]).view' "$work/check.json")
market policy show --view "$view"
market coverage --variant mobile --view "$view"
market resolve reserve --implementation --signatures --view "$view"
market export --kind all --format md --view "$view" > "$work/architecture.md"
market export --format sarif --view "$view" > "$work/review.sarif"
```

预期 6 条规则在两个变体各得一次 `TRUE`。若另一个项目中 `orders` 直接导入 `inventory/balance.ts`，`publicStock` 会给出源位置。若它改用 `@inventory`，只在 `mobile` 映射到私有实现，仍将整体阻断。示例本身使用相对路径，独立的变体正反例见[固定题](../eval/m3/cases.json)。

| 规则 | 检查对象与判定 |
|---|---|
| `forbidImports` | 字典键为规则 ID。`from` 到 `to` 的直接导入或再导出违例。`except` 只接受例外文件路径。 |
| `onlyImports` | 源范围内每个可判定目标均须匹配 `allow`。空列表禁止所有直接依赖。 |
| `layers` | `order` 从内向外。内层不能依赖外层，同层允许。`adjacent: true` 另禁止跨越中间层。每个模块须有唯一层级。 |
| `forbidDependency` | 禁止模块 `from` 到模块 `to` 的直接依赖。 |
| `entrypoints` | 域内其他模块只能经 `paths` 访问该模块。要求入口存在且归属唯一。只有模块自身时缺少可比较对象。 |
| `noCycles` | 按跨模块直接边计算强连通分量，逐条返回环内边和源位置。模块内部导入不构成跨模块环。 |
| `ownerWrite` | `entity` 指向策略中的 `entities`，由 `binding` 和 `owner` 指定资源声明与所有者。当前已审的直接越权写请求是反例。域内存在其他潜在实现且无反例时保留 `UNKNOWN`。 |

文件模式支持字面路径、`目录/**`、`**`。模块以相对目录或文件分配，重叠归属保留未知。模块规则在 `domain` 内比较，跨域限制另用依赖白名单或禁止导入。`public` 资源提示不会代替 `entrypoints`。所有者配置和直接写入流程见[手工演示](usage.md#完整演示)。

变体固定在受信策略中，`default` 始终必检。额外变体只接受精确别名映射，不加载仓库构建配置。裸 Node 内置请求按当前 Node 版本规范化为 `node:…`，不允许别名覆盖。唯一显式的 JSON 目标仅建立文件依赖。缺少变体、目标不唯一或相关动态装载未解决时报告缺口。审批目前只适用于 `default`，其他变体的所有者规则仍未知。`anchors`、`graph`、`coverage` 和 `export` 可选择图表变体，门禁始终合并全部必检结果。

## 新会话从哪里开始

以下命令省略操作者固定的 `--root`、`--state` 和读操作的 `--view`。订单业务记录来自已签审的示例环境，前面纯结构策略没有配置签署人。建立自己的记录请按[语义工作流](semantics.md)操作。

1. 查 `knowledge --query 库存` 和 `knowledge --context newOrder`。核对原问题、每一步、七项业务条件和引用。用 `route stock checkout --context newOrder --effect write` 列出入口到资源的已审请求。每一条都要单独检查 `assumptions`。无匹配时仍未知。
2. 需要补证时用 `triage`、`queue --status stale`、`task show ID`。`resolve NAME --owner CLASS --signatures` 列出签名片段，`--implementation` 限定有实现体的声明。重载按核实过的完整 `locator` 登记，原选择消失时不能自动改绑。`inspect ID` 读取完整证据。`refs ID --candidates` 还会给出声明文件和直接导入方中的同名调用，遮蔽、别名和间接调用仍需判断。翻页传上一页的 `nextOffset` 和同一 `--view`。
3. 分析者按 `guide EVIDENCE` 和 `guide SUMMARY` 逐跳签署。审阅者先独立作答，再用 `review ID` 对照发布预览，按 `guide REVIEW` 代入反例。公式、默认值或失败补救范围无法从预览重建时，先 `claim return` 补证。条件事实能证明请求，不保证成功提交或外部副作用。
4. 交接时保存视图、证据及剩余未知。`export --kind all --format json` 的 `diagrams[].edges[].proofs` 可展开到 `relations` 或策略声明。`architecture` 展示架构定义、注册、注入及映射，`modules` 聚合静态关系，`calls` 和 `data` 分别显示已审调用与数据关系。`--format mermaid` 可单独取图。命名导出覆盖完整选定图，不接受分页或路径筛选。一次只要一条路径时用 `graph --from A --to B` 或未指定图名的 `export`。

## 持续修改和复核

`sync --impact` 对照上一次已发布的视图。首次建库没有历史可比。签审状态变化时可对 `claim approve|return|reject|dispute|revoke` 加 `--impact`。提交间独立比较可用 `impact BASE HEAD --policy POLICY`，使用与 `pr` 相同的可选历史凭证。

| 字段 | 读法 |
|---|---|
| `certain` | 已变更的文件与所属模块、符号指纹、涉及的已登记入口、资源绑定、事实的状态或证明、规则结果或证据、静态解析变化。相同真值也可能出现证据变化。 |
| `possible.byCause` | `structural` 为已知反向依赖，`knowledge` 为引入事实后增加的复查对象，`unresolved` 为其余未决关联。各变体、前后视图分别遍历，取集合并集。 |
| `possible.via`、`gaps` | 解释复查线索和未解析范围。缺基线、缺旧策略或动态路径均限制可得结论。复查清单不能直接用作生产故障预测。 |

代码变更以文件、符号、名称、解析、配置与策略等键失效。格式变化可重定位，控制文件变化可能引起更广的重审。失效和撤权沿 `requires` 传播，叶子失效后依赖摘要退出查询。恢复原文不会自动恢复旧签字。用 `history`、`task history KEY` 和 `claim show ID` 追溯原因，先确认变化的叶子，再复核组合。

`watch --root DIR --state STATE --interval 250` 轮询工作树，完整核对清单，增量解析。每行是一个 JSON 事件，`ready` 表示初始视图，`updated` 表示新发布，`retry` 表示源或视图变化需要重试。`--count N` 包含初始视图，最小轮询间隔 20 ms。连续快速保存可能合并，工作区只有一个当前版本。需保留逐提交证据时显式同步各个固定提交。另一个进程可用 `node integrations/mcp/server.mjs --root DIR --state STATE` 只读访问，客户端不能更换根、策略、版本或写入身份。

## 移交签审历史和检查提议

实际运维先固定工具、依赖、Git 对象、外部策略和摘要来源。下面的 `BASE`、`HEAD_SHA` 是完整的本地提交 ID，`STATE` 为已同步并完成复核的提交模式状态。`VIEW` 为待导出的当前视图。新包、新状态、报告和信任输入均放在待查目录外。示例只在明确授权的环境使用。

```bash
node "$CLI" backup --root "$REPO" --state "$STATE" --ref "$BASE" \
  --policy "$POLICY" --view "$VIEW" --out "$NEW_BUNDLE"
```

记录回执给出的 `digest` 和 `view`。将最新摘要和对应基准、策略版本通过独立且受保护的渠道交给读者。**不要从待审树、待导入包或不受信的 CI 产物重新选取摘要。** 仅有离线包时，如果同时接受旧包和旧摘要，工具无法知道更晚的撤权。操作者须维护最新批准的基准。

```bash
node "$CLI" restore --root "$REPO" --state "$NEW_STATE" --ref "$BASE" \
  --policy "$POLICY" --bundle "$BUNDLE" --digest "$TRUSTED_DIGEST"
node "$CLI" history --root "$REPO" --state "$NEW_STATE" --view "$VIEW"
node "$CLI" knowledge --root "$REPO" --state "$NEW_STATE" --view "$VIEW"
node "$CLI" pr "$BASE" "$HEAD_SHA" --root "$REPO" --policy "$POLICY" \
  --bundle "$BUNDLE" --digest "$TRUSTED_DIGEST" > "$REPORT_FILE"
```

- 包上限 64 MiB，包含签审日志、投影、依赖与变更键。提案和复核文本可能含业务敏感信息。包和私钥要求当前用户私有，策略要求组与其他人不可写。三者都要求普通文件，禁止链接。包没有源文件表，恢复时从相同源码、提交模式、兼容解析格式与策略重建，核对摘要、签名、历史、视图与证据。原地覆盖或合并历史会被拒绝。工作树包不能用作 Git 模式的基准。
- `pr` 不切换工作树，也不接收工作库。它先在临时目录校验基准，再同步提议版本，过期事实会先撤下。省略包与摘要时从空历史开始。`impact` 只作诊断。`pr` 和 `check` 的退出码为 `0` 通过、`1` 违规、`2` 输入或运行错误、`3` 未知。CI 只可接受 `0`，不得丢掉子进程退出码。
- [本仓工作流](../.github/workflows/invaria.yml) 用已含 M3 的基线提取工具、锁文件和策略。拟合并树只作为 Git 数据读取。另一个隔离任务运行候选测试。旧基线缺少 M3 时明确提示缺失，仍需保留现有生产检查和独立审批。
- `policy diff --policy OLD --against NEW` 只预览两个外部策略。由操作者审批后更新原固定路径，再运行 `sync --impact`。策略摘要变化会撤下过往适用事实，旧策略无法读取时不重造先前的判定。需要历史对照时请在替换前封存版本与签审包。
