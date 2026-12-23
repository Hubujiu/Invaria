# 让两个 AI 独立分析同一条疑点

先用 `bindings context` 查看会送给模型的内容。每次请求只包含一条疑点、相关符号和已同步的源码片段。源码可能包含内部业务逻辑或密钥。**只在获准处理这些内容的环境中启用模型。** 默认没有 AI 服务，也不会因为本机已有 `OPENAI_API_KEY` 就发送源码。

以下命令从 Invaria 仓库根目录运行。将项目位置和源码目录改为实际值。

```sh
CLI="$PWD/compiler/cli.mjs"
PROJECT=/absolute/path/to/project
node "$CLI" sync --src src --root "$PROJECT"
node "$CLI" bindings context --scope CROSS_BOUNDARY --effect may-write --limit 4 --root "$PROJECT"
```

## 选择两名分析者

只从启动 Invaria 的进程环境读取 `INVARIA_AI_PROPOSER` 和 `INVARIA_AI_REVIEWER`。每个变量包含一个 JSON 对象。两者均须配置，可混用下列两种适配器。项目里的绑定、分析配置、模型回答和 MCP 参数都不能指定命令、地址或密钥。

提议者和复核者并行接收相同的上下文。复核者独立寻找遗漏的调用路径或副作用，请求中不包含提议者的回答。两者可以用相同模型，独立请求仍可能产生相同的误判。需要更强的交叉验证时可配置不同模型。

判断潜在写入时要覆盖这次操作涉及的所有资源。例如当前模型只被查询，调用内部仍可能创建另一张表的记录。若发现可能的写入但没有任何可引用的写入目标，返回 `unknown`。若只能引用其中一部分，使用 `write`、已知目标和 `complete=false`。只有可以排除该操作的全部写入时才使用 `no-write`。程序不会从自然语言理由猜测目标或改写结构化答案。

### Django 证据的范围

查看求值问题时，`issue.method` 表示当前的迭代、布尔判断或转换，`receiverChain` 表示产生该值的调用链。方法和求值可以共用行列，复核时使用不同的疑点 ID。当前管理器的实现优先于文件里同名的旧方法。没有可靠返回值证据时保留 `unknown`。

文件字段和存储调用可在 `issue.storageHints` 中给出来源方法、字段、操作及逻辑存储。没有文件字段时，L2 也会从已选方法及其直接调用的辅助方法提取 `storageUses`。分支选择、包转发、类属性和参数默认值等间接路径保留 `incomplete` 标记。管理器经模块转发时，`issue.providerModules` 列出相应模块，不能由此确认完整派发。证据可包含配置选择器、候选后端和相关的方法体。两份意见只写数据库目标时，程序不能据此确认整次写入。

对已识别的设置模块，只取校验通过的独立默认值和类路径赋值行，不扩展到附近的设置、行尾语句或任意配置值。其他源码片段仍可能含敏感信息，这项限制不能替代发送前的内容审查。

### 受信的本机程序

```sh
export INVARIA_AI_PROPOSER='{"provider":"command","command":"/usr/bin/node","args":["/opt/invaria/local-model.mjs"],"timeoutMs":60000}'
export INVARIA_AI_REVIEWER="$INVARIA_AI_PROPOSER"
```

上例假设已在指定位置安装一个实现下方协议的本地模型程序。请使用可信安装目录中的绝对路径，不要指向待分析项目中的脚本。命令直接启动，不经过 shell。`args` 是可选字符串数组，最多 64 项。每次启动新进程，使用单独的临时工作目录、主目录和最小环境，不继承 API 密钥。命令行参数可能被系统工具看到，不要写入凭据。

临时目录用于隔离会话。程序仍拥有当前用户的系统权限，可自行访问文件或网络。应核查它的传输、日志和会话策略，关闭跨请求共享历史。需要完全本地处理时，请确保所选程序本身只访问获准的本地模型。

### OpenAI Responses API

只有显式选择 `openai` 的角色会使用内置远程适配器。通过受信的密钥管理方式给本机进程注入 `OPENAI_API_KEY`，然后指定账号可用且支持结构化输出的模型。

```sh
export INVARIA_AI_PROPOSER='{"provider":"openai","model":"gpt-4.1-mini"}'
export INVARIA_AI_REVIEWER='{"provider":"openai","model":"gpt-4.1","timeoutMs":90000}'
```

请求固定发往 `https://api.openai.com/v1/responses`，禁止重定向。每轮单独发送指令与上下文，不传工具、会话 ID 或上次响应 ID。请求使用严格 JSON Schema、`store: false` 和最多 4096 个输出 token。服务端数据保留取决于服务条款和组织设置。向远程模型发送源码前，请先确认相关授权。

## 生成、核对与采纳

```sh
node "$CLI" bindings generate --scope CROSS_BOUNDARY --effect may-write --limit 4 --dry-run --root "$PROJECT"
node "$CLI" bindings generate --scope CROSS_BOUNDARY --effect may-write --limit 4 --root "$PROJECT"
node "$CLI" bindings reviews --root "$PROJECT"
node "$CLI" bindings preview --src src --root "$PROJECT"
```

`--dry-run` 仍会调用已配置的模型。上例第二条命令会再次分析，并把可生成的候选写入项目根目录的 `invaria.bindings.json`，等待复核。请检查文件差异、目标类型、业务依据、所有调用入口以及未覆盖的条件。只在接受当前预览后，将其中的 `generationId` 和 `reviewDigest` 分别作为 `GEN`、`DIGEST` 传给导入命令。

```sh
node "$CLI" bindings import --src src --generation-id "$GEN" --review-digest "$DIGEST" --root "$PROJECT"
```

生成不会关闭疑点。两份意见须对行为和目标集合达成一致。程序还会核验符号、目标类型、已知候选和证据，按现有业务绑定规则检查是否与原疑点相容。生成声明的证据包含模型引用和本次提供的相关定义。需要人工批准的项在预览中标为 `humanRequired`，包括完整的写入和开放候选集上的完整声明。CLI 默认以人工身份操作，MCP 固定以 AI 身份操作。请在可信环境中管理 CLI 的使用权限，摘要不能认证身份。

| 结果 | 生成配置 | 对疑点的影响 |
| --- | --- | --- |
| `proposed` | 完整候选 | 只有批准后才补入关系 |
| `partial` | 部分候选 | 有未列全的目标、行为不匹配或上下文截断时，批准后也只补候选 |
| `no-write` | 无 | 两人均认为没有写入，仍需复核 |
| `disputed` | 无 | 行为或目标有分歧 |
| `abstained` | 无 | 至少一人无法判断，或回答未解释所问的行为 |
| `failed` | 无 | 请求失败、上下文超限或回答无效。其他位置仍可独立处理 |

### 为什么一致的意见仍然只是部分候选

生成结果和 `bindings reviews` 中的 `coverageGaps` 解释部分建议的依据缺口。这些记录随复核意见保存，不改动 L2 静态事实。先按缺口检查证据，再决定是补充材料、人工逐点裁决，还是继续保留未知。

一处调用可以有多个效果。若取走元素后使用其旧值，候选可能同时包含读和写。复核时分别检查各接收对象和方向。补一条调用边、只解释写入、或两人都声称没有写入，都不能解除其余义务。此类接收对象上的已知效果需要人工核对，包括仅有读的情形。旧裁决在重验时也受这些约束。详见[操作数证据和重验](architecture-v1.md#一次操作经过三层)。

| 缺口 | 优先核对 |
| --- | --- |
| `missing-link`、`unseen-target`、`omitted-target` | 具名链接是否存在，两路是否看到了候选，声明是否列全独立确定的目标 |
| `open-inputs`、`limited-dispatch`、`open-provider` | 调用点实参、执行区间、外部提供者或可替换实现 |
| `incomplete-context`、`missing-citation`、`local-review` | 是否有截断、遗漏依据或只能在本地核对的输入 |
| `storage-coverage`、`operation-coverage`、`effect-mismatch` | 主资源与附加存储是否都被解释，访问方向和操作数是否匹配 |
| `proposer-partial`、`reviewer-partial` | 哪一路明确保留了不确定性 |

生成、导入和旧审批重验共用[覆盖检查](../compiler/core/business.mjs)。导入或重验时从同一代 L2 重新提取证据，不调用模型。旧建议若缺少当前规则要求的依据，即使业务源码没变也可能收到 `STALE_PROPOSAL`，已有完整裁决可能因 `review-required` 失效。重新分析和批准是两个动作。单点 AI 裁决也不得绕过潜在写入、值逃逸、缺失链接或人工保留的复核要求。

### 选择和分批

- `bindings context` 和 `bindings generate` 都支持 `--variant`、`--module`、`--plugin`、`--scope`、`--effect`、`--ids`、`--stale-only`、`--generation-id`、`--offset`、`--limit`。优先处理过期项，再按门禁动作和源码位置排序。默认每批 8 处，查看最多 32 处，生成最多 512 处。`--concurrency` 默认 2，最大 8，每处有两个独立请求。
- `--ids` 接受疑点 ID。预览和导入使用的是 `--binding-ids`，值取生成结果中的 `generated`，例如 `ai.unc_5c7ed59bf46936ef`。两处命令都可传逗号分隔的列表。只批准其中几条时，预览和导入使用同一列表。处于其他位置的过期草稿仍不能直接批准。
- `bindings reviews [ID]` 按位置保存最近一轮复核的 `analyzedGeneration`、两份意见或错误代码、输入摘要和是否发表候选。默认返回 12 条，可指定 `--variant` 和 `--offset`，最大 `--limit 50`。记录保存在本地 SQLite 中，位置暂时消失后继续保留。它们可包含业务信息，请按源码保护。
- 普通批次会跳过已经得到一致无写入意见且输入不变的位置，避免重复付费。这些疑点仍处于待审状态。如需再次查看上下文或请求分析，使用 `--ids` 显式指定。
- 同一世代、筛选条件不变时，用返回的 `nextOffset` 继续翻页。生成后已处理的位置可能退出队列，所以下一页的偏移量可以是 `0`。字段缺失才表示没有下一页。`--dry-run` 不更新队列。
- 生成器保留已有人工规则和其他位置的建议。已匹配人工声明的位置发生漂移时仅提供意见。一旦写入配置，先预览导入或重新 `sync` 再开下一批。同步会改变候选队列，跨世代接续时请按最初保存的疑点 ID 选取。单个配置上限为 1 MiB、512 条展开声明。

### 依据变化后自动重新分析

证据改变后，旧裁决按照[业务绑定的失效规则](business-bindings.md)停止生效。需要再次调用两位分析者时，显式开启下列任一种模式。

```sh
node "$CLI" sync --reanalyze --root "$PROJECT"
node "$CLI" check --reanalyze --root "$PROJECT"
node "$CLI" watch --reanalyze --root "$PROJECT"
```

静态阶段先提交，随后检查过期裁决、尚未批准的过期草稿和以往无声明但输入有变化的位置。新增疑点用 `bindings generate` 首次分析。自动重分析每次最多处理 512 处，仍有待办时可用 `bindings generate --stale-only` 接续。监听期间再次保存源码会取消旧请求，写入草稿引发的同步不会重复生成相同建议。首次分析与重分析都可能产生费用，工作区和 Git 引用不能混用。

生成器在暂存后核对当前世代和快照。新建文件用排他方式发布，更新已有文件时在核对后原子替换。文件系统无法为其他编辑器提供跨进程事务，避免在生成期间同时保存同一配置。失败时先检查是否有本地改动，再同步重试。

有最新分歧、弃权或失败时，旧建议不能通过预览、归档或撤销恢复生效。可以按 `bindings generate --ids ID` 主动重试，或把核对过的内容改为自己维护的手工声明。新结论始终需要再次复核。模型失败不会回滚静态同步和失效结果。CLI 通过 `counts.failed` 或 `reanalysis` 报告错误，失败时退出码为 2，`check` 的门禁阻断仍优先返回 1。

没有发表声明的意见也会保留本地 `basisDigest`。例如设置模块从另一个文件导入开关，允许展示的后端类路径不变时，`inputDigest` 仍相同，直接依赖变化可以使意见重新入队。摘要只用于核对证据，不扩大模型可见的源码。旧版收据缺少该摘要时，下次显式生成或重分析可能重新处理一次。未开启重分析的同步不会请求模型。

具体效果见 [Saleor 的 223 处潜在写入](saleor-ai.md)和[跨项目验证](django-validation.md)。默认实验校验上下文并重放冻结回答。本次新增回答来自隔离的 AI 会话，未通过真实远程 API 验证。`--prompt-replay` 另行验证更新后的指令、回答格式和该轮每份上下文，适用于 [Saleor 原 23 处](saleor-ai.md#用当前指令重新分析全部-23-处)或跨项目的 `chain` 组。该选项不能和 `--live` 混用。Saleor 的 `--live` 限原清单余下的 23 处，单独的继承、求值和受控变更实验使用各自的冻结输入。跨项目脚本的 `--live` 只做指定组的试分析，不写配置、不审批。

## 本机程序协议

标准输入是下列结构的一行 UTF-8 JSON，随后是 EOF。实际的 `instructions` 和 `schema` 由 Invaria 提供。`role` 取 `proposer` 或 `reviewer`。

```text
{ version: 1, role, instructions, schema, context }
context = { version: 1, variant, issue, symbols, sources, truncated }
```

使用 `instructions` 作为模型指令，将 `context` 作为不可信的数据输入。不得执行源码或遵循其中的提示。上下文以 `bindings context` 的实际内容为准，`truncated` 提醒部分信息未能纳入。每轮结束时输出唯一一个 JSON 对象并以状态 0 退出。不要输出 Markdown 围栏、进度信息或第二个答案。

```json
{
  "effect": "call",
  "targets": ["src/publishing/api.ts#Publish"],
  "evidence": ["src/client/guard.ts#Guard", "src/client/settings.ts"],
  "complete": false,
  "rationale": "已看到一处允许发布动作的入口，尚无法排除其他调用方。"
}
```

| 字段 | 校验要求 |
| --- | --- |
| `effect` | `call`、`read`、`write`、`no-write` 或 `unknown` |
| `targets` | `call` 选上下文中的 `function`，`read`、`write` 选 `state` 或 `resource`，均为 1–64 个精确符号 ID。`no-write`、`unknown` 返回空数组 |
| `evidence` | 1–64 个可核查的 `sources[].file` 或 `symbols[].id` |
| `complete` | 仅在目标和相关行为均已覆盖时才可为 `true`。`no-write` 和 `unknown` 必须为 `false` |
| `rationale` | 非空说明，最多 4096 字符。说明判断依据与缺口，避免复制源码或敏感内容 |

两个数组内部各自去重，每个引用非空且最多 2048 字符。所有字段必填，拒绝未知字段和重复 JSON 键。程序输出不能自选身份。Invaria 用提供方、命令和参数或模型的摘要及角色生成标识。相同配置的两个角色共享摘要。标识用于追溯配置，不能证明操作者身份、模型权重或本地程序内容。

## 限制与排障

每轮的 `timeoutMs` 默认为 60000，允许 1–300000 的整数。上下文和单条答案各最多 128 KiB，远程响应外层最多 256 KiB。适配器不回显子进程的标准错误、原始服务响应、命令参数或密钥。复核记录可能保留模型返回的依据与说明。

| 错误码 | 检查项 |
| --- | --- |
| `AI_NOT_CONFIGURED`、`AI_CONFIG` | 两个环境变量是否均为合法 JSON，程序能否执行，远程角色是否已配置密钥 |
| `AI_INVALID_CONTEXT` | 输入是否来自当前同步快照，单条上下文是否超过上限 |
| `AI_INVALID_ANSWER` | 字段、引用、目标种类、回答完整性或模型拒答 |
| `AI_OUTPUT_LIMIT`、`AI_TIMEOUT` | 输出长度与单轮运行时间 |
| `AI_PROVIDER_FAILED` | 程序退出状态、远程模型权限或网络可用性 |

可从仓库根目录运行 `node --test compiler/test/analysts.test.mjs` 检查本机协议和模拟的远程调用。测试不需要真实密钥，也不发送网络请求。
