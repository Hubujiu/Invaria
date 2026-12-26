# 外部 Agent 如何留下可复用的实现知识

[操作手册](usage.md) · [库存问题清单](../examples/market.semantic.json) · [可执行演示](../scripts/demo-semantic.mjs)

例如，订单结算是否会扣减库存？`checkout` 调用 `reserve`，但重试命中时可以提前返回。即使进入 `hold`，库存不足也会阻止扣减。只看文件依赖无法回答这个问题。Invaria 保存三条独立核对的关系和它们组合成立的条件，并在底层依据变化时撤回依赖它们的结论。

在工具仓库安装锁定依赖后运行 `npm run demo:m2`。本地安装包也可在包目录执行 `node scripts/demo-semantic.mjs`。演示在临时目录模拟分析和复核，用断言检查视图与失效。实际授权由操作者控制。

## 一个视图贯穿三个层次

```mermaid
flowchart TD
    code[工作树或固定 Git 提交] --> sync[全仓清点和增量解析]
    policy[仓库外受信策略] --> q[待判断的架构问题]
    sync --> idx[文件与版本 / 声明与位置 / 静态依赖 / 缺口]
    idx --> q
    q --> agent[外部 Agent 核对语义和条件]
    agent --> proposal[绑定当前视图并提交证据]
    proposal --> verify[机器校验坐标、声明、上下文与上游]
    verify --> review[独立授权审核]
    review --> active[适用的已审事实]
    active --> summary[明确审核的条件摘要]
    idx --> l1[L1 确定性规则]
    policy --> l1
    active --> l1
    l1 --> l3[L3 查询、路径与报告]
    summary --> l3
    active --> l3
    sync --> stale[变更键与撤回原因]
    review --> stale
    stale -->|沿证明反向传播| q
```

- **L1** 用 `check` 执行受信策略。禁止导入规则只看确定的结构依赖。所有者规则可以引用指向唯一资源、处于约束域内的已审直接写入。调用方的间接作用不会被当作它自己的直接写入。存在反例即阻断，缺口保留 `UNKNOWN`。
- **L2** 用 `task` 组织分析，用 `claim` 保存提交、证据、复核、冲突和历史。CLI 不判断某个同名方法是不是 ORM、容器或业务入口。外部 Agent 要核对实际声明、数据、分支、替代实现和反例。
- **L3** 从同一视图派生 `effects`、`graph` 和 `export`。可以一次取回一个条件作用、全部前置假设和每一跳。没有足够依据时保留未知。报告不调用模型。

## 从一个业务问题开始

试着问“同一订单重试会重复扣库存吗”。先读已审记录。下面命令省略相同的 `--root`、`--state`，读操作固定 `--view`，写操作使用自己的 `--key`、唯一 `--request` 和当前 `--expect-view`。每次写成功都要使用回执里的新视图。

```sh
invaria knowledge --query 库存
invaria knowledge --context newOrder
invaria claim list --active --brief
invaria guide EVIDENCE
```

`knowledge` 按原问题、起止声明和业务要点查子串。每份记录包含结论、条件、原子路径、假设、证据定位、未决问题与复核者。空列表只说明没有匹配的已审结构化知识。已有的普通事实和旧摘要可通过 `claim list --active`、`effects` 查询。做决策前先核对版本、绑定、场景和所有跳的条件。

1. **定位和取证**。在任务队列中找相应问题，或用 `task open` 登记假设。入口传给谁，最终直接请求谁，分开判断。用 `task show` 检查受信规则涉及的精确声明与方向。框架类不能代替被写的字段。普通函数调用不会自动升级成资源写入。通过 `--via`、`--watch`、`--lookup` 登记结论依赖的辅助函数、文件与候选集合，遗漏依赖会妨碍失效。
2. **保存原子关系**。每跳提交 `condition`、`reason`、`unknowns` 和可复核的操作站点。若第三方掌握了完成、提交或回滚逻辑，仅记录发出请求。独立确认每一跳后才可组合。
3. **按读者需要组织答案**。运行 `guide SUMMARY`。对自行提出的正向业务摘要，`claim propose` 用 `--site 0` 和 `--requires` 指定按执行顺序排列的已审 ID，另用 `--notes` 提交下表中的七类内容。普通读写见证也可以显式附带业务说明。对于不适用项给出范围依据，无法确定的内容明确列入未知。证据不足可以补证、提交部分判断或弃权。
4. **按将要发布的内容复核**。先在看不到提案的条件下独立回答，再用 `claim show ID` 和 `review ID` 对照原文与预览。只靠预览代入一个边界输入。不能推出答案时用 `claim return ID --reason …` 退回，说明具体缺口。能够复述且与原文相符，再执行 `claim approve ID --seen STAMP --probe … --answer … --reason …`。确认码绑定当前视图与这一份提案。其余写入改变视图后，必须重新预览。
5. **让新会话使用**。运行 `knowledge ID`，可直接按 `path`、`notes` 与 `support` 复述。`effects` 检查场景与条件，`check` 重算治理结果。证据发生实质变化或上游被撤销时，关联摘要从正式结果消失。恢复旧源码不会恢复批准。复核挑战及回答保留在历史中，读者无需依赖审核对话。

| `part` | 答案要包含的内容 | 示例 |
|---|---|---|
| `inputs` | 第一跳的原始参数、默认值、实际传值 | `checkout` 传入 id、sku、qty |
| `branches` | 提前返回、空输入、临界值 | 同一请求命中凭证后直接返回 |
| `transform` | 公式、顺序、边界比较 | 数量相等允许扣到 0 |
| `request` | 末跳请求的具体对象及参数 | `stock.set(sku, current - qty)` |
| `order` | 执行先后、等待、可跳过操作 | `hold` 正常返回后登记凭证 |
| `failure` | 传播、重试、补偿对象与范围 | 订单号冲突时抛错 |
| `limits` | 可观察的结果和不保证的结果 | 进程内请求不保证持久化 |

例如 `{"part":"request","hop":3,"basis":"operation","text":"对本次 sku 请求写入 current - qty" }`。`hop` 在展开后的实证路径中从 1 起算，每跳至少一条。`basis` 选主体声明 `subject`（默认）、直接操作 `operation` 或目标声明 `target`。引用坐标来自活跃证据，行号发生移动时可重新定位。避免把固定行号写进长期复用的语义文本。

机器核对格式、引用、依赖、视图和权限。填满七栏或签完审核不等于语义已经被机器证明。`review` 是预览，独立调查仍需要人员或外部 Agent 的工作流程来保障。`npm run demo:m2` 用不同临时身份演示完整机制，脚本预设的判断不计入独立评测。

## 声明问题与依赖

完整配置见库存问题清单。问题写入操作者在仓库外维护的 schema 4 策略，`sync --policy FILE` 固定受信路径。`questions` 是待核对的假设，不能用来预置答案。下面是一项策略问题。

```json
{
  "id": "reserve",
  "from": "src/inventory/index.ts#reserve",
  "to": "src/inventory/balance.ts#hold",
  "predicate": "call",
  "context": "newOrder",
  "question": "哪一种重试会在调用 hold 之前返回？"
}
```

`from` 和 `to` 使用相对文件路径与词法名称，例如 `src/core/Low.ts#Low.update`。用 `resolve NAME --signatures` 核对签名与范围。重载或同名读写器可直接复制返回的 `locator`，例如 `文件#类.方法@s_…`。后缀仅对存在同名候选的完整 ID 有效，不能自行猜测。仍缺失或歧义时无法正式提交。`context` 是可复用的场景名。同一场景下仍要逐项检查参数、控制条件和未知。语义任务和批准仅用于 `default`。其他必检结构变体不继承这些审批。

| 可选字段 | 谁负责提供 | 作用 |
|---|---|---|
| `via` | 问题定义者 | 补充中间声明，如构造器、别名来源或配置工厂。机器附上每项声明的证据 |
| `watch` | 问题定义者 | 跟踪额外文件，包括尚未出现的文件。路径须精确 |
| `lookup` | 问题定义者 | 跟踪指定名称的候选集合和候选实现，包括原先为空的集合 |
| `gaps` | 问题定义者 | 列出固定缺口，阻止完整排除 |
| `exclusive` | 策略维护者 | 同主体、谓词、场景、作用方向下的互斥组。多个选项获批会形成争议 |
| `effect` | 问题定义者 | `summary` 与 `no-effect` 必填，取 `read` 或 `write` |

政策会拒绝同一主体、目标、场景、谓词和方向的重复问题。通过 `task open --from … --to … --context … --predicate … --question …` 也可签署额外问题，使用 `--via`、`--watch` 和 `--lookup` 时传 JSON 字符串数组。额外问题的范围不足以证明完整排除。策略变化会退役原有额外问题，保留审计历史。

## 分析、复核与复用

下列命令片段使用同一个仓库和私有状态目录。用 `invaria` 指代本地 CLI。需要 Git 提交模式时每次提供相同的 `--ref`。每次写入都将 `V` 换成刚返回的完整 `view`，并为新动作生成唯一 `--request`。只有重试同一动作才沿用请求键和原视图。私钥路径由其持有人提供，不能写进问题、源码或 JSON 输入。

### 先读已知结论

```bash
invaria coverage --view "$V"
invaria claim list --active --brief --view "$V"
invaria queue --risk protected --view "$V"
invaria task show reserve --view "$V" --limit 20
```

`coverage.semantics.obligations` 区分受信问题、额外假设与语法候选，按风险、谓词、模块和状态计数。`decided` 只计生效结论。`claim list --brief` 保留主体、目标、条件、未知、身份、依赖 ID 和所有引用坐标。`claim show ID` 提供完整文件哈希、字节范围、签署事件及历史。`queue` 和 `task show` 用 `nextOffset` 续页。未读的候选不能算作已核对。问题领取使用 `task take ID --seconds 1800`，持有人可以 `task release ID`。租约只用于协调，超过 `until` 后其他分析员可接管。

| 要做的事 | 参数从哪里取 | 常见问题 |
|---|---|---|
| `task show reserve` | `queue` 的 `key` 或完整任务 `id` | `newOrder` 是多道题共享的场景名，用于 `--context` |
| `inspect SYMBOL_ID` | `find` 返回的 `s_…` 或任务的 `subject`、`target` | `文件#词法名称` 供策略定位。只有 `group` 时存在歧义 |
| `claim show ID` | 提案收据的 `ids` 或已存事实的 `c_…` | 区分问题、任务修订和实际提交 |
| `read FILE LINE --lines N` | 行号从 1 开始，`N` 取 1 到 120 | 接近文件结尾时自动缩短。用 `nextLine` 续读 |
| `context FILE:3-7 FILE:17-20` | 已知范围，两端都在原文内 | 一次最多 20 段、240 行、32 KiB。未知末行时先用 `read` |

### 再补一条见证

用 `inspect SYMBOL_ID` 核对精确声明，`context FILE:START-END[…]` 批量读最多 240 行。操作位置按 `task show` 中的 `site` 编号。预览被截断时复查原文。`N` 为人工或外部 Agent 核对后选定的编号。

```bash
invaria claim propose reserve --site "$N" \
  --condition '参数有效，且调用时没有找到已有的预占凭证' \
  --reason '命中凭证时提前返回，未命中才调用 hold(sku, qty)' \
  --unknowns '["是否库存充足","本次运行是否执行到此处"]' \
  --key "$ANALYST_KEY" --expect-view "$V" --request "$REQUEST"
```

机器从选定操作构造不可随意删改的引用链，覆盖主体、补充声明、可解析的相关导入和目标。批量提交用 `task show ID --site N` 取得 schema 2 模板，填条件、理由和剩余未知，`claim submit --input -` 一次最多 16 条不同任务，任一失败则整批拒绝。语法自动产生的直接写入候选保留 schema 1 模板，见[完整演示](usage.md#完整演示)。

| 谓词 | 记录的关系 | 不能直接推出 |
|---|---|---|
| `call` | 给定条件下的调用点 | 执行次数、返回成功 |
| `inject` | 提供方、作用域或构造路径的选择 | 每次请求都新建实例 |
| `route` | 注册点与分派点的映射 | 所有匹配请求都执行视图 |
| `read`、`write` | 对指定资源的直接请求 | 实际后端、成功写入或事务提交 |
| `flow` | 数据传递、变换或内存赋值 | 持久化 |
| `mapsTo` | 实现和架构元素、配置或字段的对应 | 实际部署采用默认配置 |
| `summary` | 显式核对的组合路径或严格委托的排除 | 未经审阅的路径、全局完备性 |
| `no-effect` | 指定函数体对具体资源与方向的受限排除 | 其他方向、参数求值、调用方及部署的性质 |

`mapsTo` 可用 `--site 0` 指向整个声明。`summary` 和 `no-effect` 也使用 0。不能支持给定正面关系时，签署 `task abstain ID --reason …`，注明核对范围和缺口。已有部分依据可以设置 `--extent partial` 和非空 `--unknowns`。即使部分结论经过批准，也不进入正式图和门禁。

### 授权与争议

复核者先按问题独立核对，再查 `claim show ID`，检查证据、候选、条件、反例和未分析分支。机器证明位置匹配，语义判断仍由独立复核者负责。下面的批准命令适用于没有 `notes` 的提案，含有业务说明的提案还要提交预览确认码和独立反例。`evidenceStatus`、`review`、`applicability`、`coverage` 和 `active` 分别记录证据状态、审查结果、适用性、覆盖强度和能否用于当前结论。

```bash
invaria claim show "$CLAIM" --view "$V"
invaria claim approve "$CLAIM" --reason '独立核对了提前返回和实际调用位置' \
  --key "$REVIEW_KEY" --expect-view "$V" --request "$REQUEST"
```

- 在授信策略的 `principals` 中，每个身份配置唯一的 Ed25519 公钥（SPKI DER 的 Base64）和一个 `role`。签署者使用仓库外、仅持有人可读的私钥文件。私有状态目录和运行 CLI 的系统账户都在本地信任边界内。不同的模型会话不能证明组织授权。
- `analyst` 登记与提交，`reviewer` 审普通关系，`both` 兼具以上权限但不能自审。`maintainer` 可审普通与保护项，不能用该角色提交。写请求、否定和摘要要求独立维护者。`review.protected` 配置 1 或 2 位不同的维护者，默认 1。旧策略没有 `review` 且未配任何问题时，旧版 schema 1 的直接写仍由独立普通审阅者核准。
- 缺证用 `claim return`，错误用 `claim reject`，争议用 `claim dispute`，撤回用 `claim revoke`。均须提供理由和授权参数。已批准的互斥项发生冲突时都退出正式图。对争议项作出拒绝不会自动恢复另一项。解决冲突要明确处置争议，再提交与复核。
- `claim show` 的 `history` 和 `task history KEY` 可追溯签署、补证、重定位与撤回。重复的同一请求可返回历史收据。确认当前状态要重新查询 `active`，不能只看当年的审批票。

### 复用条件摘要

下面的命令针对受信问题表里的 `orderStock`。若改为用 `task open` 自行登记问题，使用返回的 KEY，并按[业务问题的操作说明](#从一个业务问题开始)附加 `--notes`。无论问题来源，先批准每一跳。`--requires` 的值是当前生效的完整事实 ID，按有向路径顺序排列。`--site 0` 把入口声明作为摘要的源证据。

```bash
invaria claim propose orderStock --site 0 \
  --requires "[\"$PLACE\",\"$RESERVE\",\"$DEBIT\"]" \
  --condition '新订单、参数合法、未命中旧凭证、库存足够且前序操作成功' \
  --reason 'checkout 经 reserve、hold 到 stock.set' \
  --unknowns '["下游支付和后续释放结果"]' \
  --key "$ANALYST_KEY" --expect-view "$V" --request "$REQUEST"
```

程序核对场景和变体相同、目标与下一个主体一致、调用后有匹配的读写或已有摘要、展开后没有重复节点。条件兼容性中的业务判断仍由审核者负责。另一个会话在审批后使用新的 `V`，从 `claim list --active --brief` 取得入口 `subject` 和资源 `target`，再按需读取。

```bash
invaria effects "$ENTRY" --target "$RESOURCE" --effect write --context newOrder --view "$V"
invaria graph --context newOrder --from "$ENTRY" --to "$RESOURCE" --view "$V"
invaria export --context newOrder --from "$ENTRY" --to "$RESOURCE" --format md --view "$V"
```

`effects` 会列出路径、条件、未知和审核身份。省略场景时可能返回多种场景，使用前先筛选。`graph` 中的 `TRUE` 只表示有对应已审路径。仅凭两条相邻边不能组成摘要，路由注册也不能代替实际调用。

### 排除范围与重分析

`--extent closed` 边界很窄。`no-effect` 只支持受信场景中的普通 JS/TS 函数声明，函数无参数、非异步、非生成器，主体仅一条返回字符串、数字、布尔值或 null 字面量的语句。未解析的变体、额外调用依赖、缺失控制文件或剩余未知都会阻止闭合。闭合摘要只能委托同一主体、目标、场景和方向的完整排除。排除不会生成一条正向关系，也不能把整个所有者规则改成通过。

一次 `sync` 比较文件语法指纹、声明与签名、名称集合、解析结果、受信策略、受关注文件和配置。机器仅能跟踪已知依赖。外部服务、运行时环境和未声明的动态选择保留为未知。常见项目配置和锁文件变化会触发保守重验，不能把这种全域撤回当作普通精确失效。

1. 只改无关文档或可唯一重定位的格式时，保留适用结论。若位置变了，当前证据会刷新，历史仍保留原始提交。
2. 实现或候选集合变动时，用 `changes --since G`、`queue --status stale` 和 `claim show ID` 追踪。声明和依赖按实际变化键撤回，再沿 `requires` 反向传播到上层。授权撤销和争议同样影响依赖项。
3. 原文恢复后，历史证据仍可查，旧授权不自动生效。重新分析和独立审批会产生新事实 ID。仅在新的 `view` 下读取图、规则和报告。
