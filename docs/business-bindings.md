# 用业务依据复核动态调用和读写

当分析器已经发现一个动态位置，而维护者知道它受哪份注册表、路由或业务约束控制时，可以在项目根目录写 `invaria.bindings.json`。每条声明指向现有疑点，复核通过后进入原有裁决历史。分析过程中不执行业务程序、表达式或条件。

**先判断能否列全目标。** 只知道几个可能的处理函数时，保留默认的 `partial`。只有在记录的前提下能解释该位置的全部相关行为，才写 `complete: true`。声明由复核者负责，工具无法证明线上调用一定满足这些前提。

也可以[让两位 AI 独立起草并核对声明](ai-provider.md)。手工与生成的声明共用同一个文件、裁决历史和过期机制。分歧、弃权和无写入意见只保存在本地复核记录里。参考 [Saleor 的双目标生成样例](gate/evidence/saleor-resource-bindings.json)。

## 在临时目录试一次

从 Invaria 仓库根目录运行。环境准备见 [README](../README.md)。示例中的 `Submit` 按传入动作查找函数。`Guard` 比对常量 `publicAction`，它当前只允许 `Publish`。

```sh
CLI="$PWD/compiler/cli.mjs"
PROJECT=$(mktemp -d)
cp -R examples/bindings/src examples/bindings/invaria*.json "$PROJECT/"
node "$CLI" sync --init-from-repo --root "$PROJECT"
node "$CLI" trace Submit documents --root "$PROJECT"
node "$CLI" bindings preview --root "$PROJECT"
```

此时门禁为 `blocked`，路径为 `unknown`。查看预览中的调用位置、目标、业务依据和完整性。示例假设所有外部请求都经过 `Guard`。接受这个假设后，显式导入并查看结果。

```sh
node "$CLI" bindings import --root "$PROJECT" --actor ai --actor-id demo
node "$CLI" trace Submit documents --root "$PROJECT"
node "$CLI" assumptions --actor ai --root "$PROJECT"
node "$CLI" check --out out --root "$PROJECT"
node "$CLI" resolutions export --root "$PROJECT"
```

本例门禁变为 `pass`。路径经过 `Submit → Publish → Save → documents`，第一段带有 `bindingId=document-submit`、`provenance=ai` 和原始疑点 ID。路径的 `truth` 为 `true`，`staticTruth` 仍为 `unknown`。打开临时项目的 `out/index.html`，在复核队列中点击依据即可查看快照源码。

只改允许的动作，保留调用表达式和绑定文件。

```sh
printf "%s\n" "export const publicAction = 'Save'" > "$PROJECT/src/client/settings.ts"
node "$CLI" sync --root "$PROJECT"
node "$CLI" uncertainties --status stale --root "$PROJECT"
node "$CLI" trace Submit documents --root "$PROJECT"
```

原裁决变为 `stale`，补充调用撤回，路径回到 `unknown`，门禁重新阻断。现在允许的是私有的 `Save`。即使将绑定改为指向它并重新批准，`PRIVATE_ENTRY` 也会拦截该调用。只恢复源文件不会自动批准旧结论。

## 配置格式

以下为[示例声明](../examples/bindings/invaria.bindings.json)。文件格式版本为 1，Invaria 的分析结果与裁决归档沿用 Schema v3。机器可读的约束见 [BusinessBindings](schema-v3.json)。

```json
{
  "version": 1,
  "bindings": [
    {
      "id": "document-submit",
      "from": "src/client/submit.ts#Submit",
      "expression": "actions[op](id, text)",
      "kind": "call",
      "target": "src/publishing/api.ts#Publish",
      "condition": { "op": "Publish" },
      "evidence": [
        "src/client/guard.ts#Guard",
        "src/client/settings.ts#publicAction"
      ],
      "complete": true,
      "rationale": "在此示例中假设所有外部请求都经过 Guard。它只接受 publicAction 指定的发布动作。"
    }
  ]
}
```

| 字段 | 如何填写 |
| --- | --- |
| `id` | 文件内唯一，最长 96 个字符。首字符为英文字母、数字或下划线，后续也可用点和短横线 |
| `variant` | 省略时选 `default`。多个构建变体分别声明和复核 |
| `from` | 用 `uncertainty inspect` 返回的 `enclosing`，也可给出共享同一规则的符号 ID 数组。每个符号必须恰好匹配一个位置 |
| `expression`、`uncertaintyId` | 至少一个。表达式精确匹配 `reason.expression`，包括空白。相同表达式出现多次时，使用具体疑点 ID 并只写一个 `from`。同时填写时两者都要匹配 |
| `kind` | `call` 指向函数，`read` 或 `write` 指向状态或资源。完整裁决还需与原疑点的行为范围相容 |
| `target`、`targets` | 二选一。使用当前变体中存在的完整符号 ID。多个目标表示可能到达的分支。静态候选集已闭合时禁止额外添加集合外的目标 |
| `evidence` | 必填的非空数组，列出当前快照中的文件路径、符号 ID 或两者。路径相对项目根目录。分析范围外的文件不会被配置自动读取 |
| `rationale` | 必填。解释目标来自哪里、什么前提使它成立、有无未覆盖的情况 |
| `condition` | 可选的条件说明。值为字符串、布尔值或数字的扁平对象，最多 32 个键。只用于展示、记录和失效检查，不执行条件，也不做按参数值的路径过滤 |
| `complete` | 默认 `false`，仅增加候选。显式写 `true` 表示复核者确认目标已列全 |
| `analysis` | 仅供生成器写入，含两个角色标识、复核说明及回答、业务依据、声明的摘要。保留 `ai.unc_…` 给自动生成的声明。改为人工维护时请换用自己的 ID，并移除 `analysis` |

配置文件上限为 1 MiB。每个列表最多 64 项，多来源展开后合计最多 512 个位置、4 MiB 声明数据。重复键、未知字段、歧义、重叠匹配、找不到证据和无效目标都会使导入整批失败。不能用声明消除导入缺口、未建模的源码范围或未激活的条件分支。

## 对结果的影响

| 状态 | 查询和门禁 |
| --- | --- |
| `pending` | 只放入文件、执行 `sync` 或预览都不会自动接受声明 |
| `partial` | 可从 `refs TARGET --kind unknown`、`impact TARGET --possible` 查看候选。不会生成已确认调用或读写，不降低原有门禁强度。仍计入未解决位置 |
| `resolved` | 补充关系进入模型，参与所有权、私有入口和依赖等检查。静态事实与原始疑点继续保留 |
| `stale` | 补充关系和业务候选停止生效。保留旧裁决、依据、原因和需要复核的受保护范围。业务裁决过期后的处置至少为 `review` |

用 `coverage` 查看 `bindings` 的分项计数。用 `uncertainty inspect ID` 查看 `resolution.business` 和 `supplementalFacts`，用 `uncertainty history ID` 查看历史。离线地图与 Markdown 显示条件、目标和依据。相关 SARIF 诊断带绑定 ID 和依据。原始 `facts` 不含补充关系，同一份源码在导入前后保持相同的 `factsSha`。

### 人工逐点观察与可复用声明

先区分“可能写入”的风险上界和已经观察到的写操作。若开放的框架资源疑点恰有一个候选且与目标一致，证据中只有候选与开放标志，资源未声明附属文件字段，也没有其他存储、提供者变更或同一位置的写入证据，人工可通过 `uncertainty resolve` 在该位置记录对原资源的读取。新增写入见证时，重验会撤回这条裁决。AI 和可复用声明不能根据风险上界做这一收窄。

方法接收者的来源可能是另一模块导出的真实对象。人工逐点核对时，提交的读写方向和目标必须与每个已知接收者的操作完全匹配，不能额外补入无关调用。跨调用点复用方法访问的完整声明还要求有形参传递依据。未知实参无法用其他调用者的目标来结案。参见[操作规则](../compiler/core/relations.mjs)和[审批检查](../compiler/core/approval.mjs)。

### 何时撤回

每次成功同步、检查或监听更新，都用所选版本的源码与绑定文件重验。先按原有机制核对包围代码、候选、补充目标和直接依赖，可能得到 `code-changed`、`evidence-changed` 或 `dependency-changed`。另有以下原因。

- `binding-changed` 表示声明被修改、删除或不再唯一匹配。只改变 JSON 排版或对象键顺序不会让裁决失效。调整条件、理由或同一条声明的来源列表会使该声明对应的位置一起重验。
- `business-evidence-changed` 表示声明的依据、目标或相关直接依赖发生变化或消失。完整声明还核对已知直接调用方和引用方的集合及其代码。新增可见入口可能绕开原来的检查。
- `review-superseded` 表示最近一次本地独立复核未确认这份生成声明。撤销、恢复同一位置或重新导入旧归档也不能绕过该检查。

按文件引用会核对全文。按符号引用优先核对语法结构、签名和可见的直接依赖，缺少语法摘要时回退到文件摘要。精确的符号依据能减少同文件无关变更引起的复核。类外赋值、动态替换、跨多层调用传入的值和未纳入快照的部署配置可能不可见。遇到这些情况，补列实际控制文件、注册表和上游符号，或只保留候选。使用 `--src src,config` 可以纳入独立配置目录，同时需要为新目录安排模块归属和处理未建模文件。

原疑点消失后裁决进入历史。非法 JSON 或不符合格式的声明会使本次同步失败并保留上次成功的世代。查询旧世代不能代表当前工作区已通过检查。

### 为某个符号指定本地复核文件

例如，部署清单决定消息实际发往哪个存储。可在 `invaria.bindings.json` 中为对应变体和符号登记受检文件。下例假定清单已在被分析的源码快照内。

```json
{
  "version": 1,
  "reviewFiles": [
    { "variant": "default", "symbol": "src/app.ts#run", "files": ["src/deploy/site.json"] }
  ],
  "bindings": []
}
```

文件路径相对项目根。每个变体和符号组合只能出现一次，每个选择器列出 1 到 64 条不重复的路径，所有选择器合计最多 512 条。该配置只选择现有快照中的文件。它不会读取根目录以外的文件、扩大采集范围、赋予所有权或生成读写。预览时核对 `reviewFiles` 中的 `known` 和 `missing`。只有命中本变体符号或相应证据的选择器才约束这条裁决。若拼错了符号，`known: false` 不会阻断未命中的业务操作。对已命中的疑点，缺少必需文件时不能完成裁决或排除疑点。补齐后仍须人工复核。

关联文件的摘要参与意见、已发布建议及裁决的重验。业务依据还会沿静态下游依赖传播，遇到循环时整组计算。未使用业务声明的普通单点裁决沿用自身证据。定向修改应撤回相关结论，恢复源码不会自动恢复旧批准。若新复核替代了旧声明，即使撤销其他动作，也需处理 `review-superseded`。

本地复核文件不能经路径回退作为模型源码片段。结构化引用触及排除的输入时可返回 `AI_INVALID_CONTEXT`。该选择器不能代替脱敏或访问控制。不要把凭据、令牌或私有连接串放入受检材料。

### 把存储配置变化纳入重验

同一次管理器调用可能写入数据库和文件存储。先检查 `bindings context` 的 `storageHints`，用符号 ID 区分模型、逻辑存储和实现类。可将两个已知资源列入同一条写入声明的 `targets`。无法排除其他作用时保留 `complete: false`。不同部署变体应各自核对配置、存储身份、实际后端和所有者。

手工复核可以把经过核对的脱敏部署清单放入快照，将路径列入 `evidence`。例如在[发票样例](../compiler/eval/suites/django-resources.mjs)中，把 `src/files/storage_manifest.json` 与模型、后端源码一起列为依据。在临时库中用部分声明试验，只有清单版本从 `demo-a` 变为 `demo-b`。下次同步给出 `business-evidence-changed`，还原清单后仍为 `stale`，整个过程没有产生写边。这个例子里的清单没有出现在 AI 上下文中。

机器生成的完整声明必须说明识别到的存储操作。手写的部分声明可引入人工提供的候选。人工也能提交与自动建议不同的完整目标集合，复核者须独立核实每个存储、记录依据并承担完整性判断。

文件摘要只能发现快照内的变化。部署时换桶、切换设置模块或替换后端依赖，若没有更新任何受检输入，工具无法察觉。应让部署过程同步更新可复核的清单，记录变体、后端类、非敏感资源标识和依赖版本，避免把凭据带进源码、地图或模型输入。工具不能验证这份清单与线上环境是否一致。

### 怎样重新批准

`bindings preview` 只读。它和 `bindings import` 都支持 `--src`、`--ref`、`--full` 和 `--generation-id`。默认从当前工作区读取。若希望使用仓库的架构策略，请先执行 `sync --init-from-repo`。业务绑定的导入不会额外替换内部策略。

可用相同的 `--binding-ids ID1,ID2` 只预览和批准选中的声明，作用域重叠仍会报错。无筛选时，已经找不到位置的生成声明列在 `orphaned` 中，请审阅后清理。新增或变更的 AI 声明必须提交预览的世代和摘要。开放候选集的完整声明及完整写入声明还要求人工批准。对应的归档也要保留人工归因。

复核预览中所有位置后，将其中的 `generationId` 和 `reviewDigest` 分别传给下一条命令。首次采纳也建议带上两者。过期记录必须提供本次预览摘要，摘要绑定世代、源码快照、插件和所选结论。依据改变后需要重新预览。

```sh
node "$CLI" bindings preview --root "$PROJECT"
node "$CLI" bindings import --generation-id "$GEN" --review-digest "$DIGEST" --root "$PROJECT"
```

同一有效裁决重复导入保留原归因和裁决历史。已有冲突裁决时，先核对历史并按需使用 `uncertainty reopen`。一次 `undo` 撤销最近一批批准，保留本次同步导致的过期和归档。CLI 默认使用 `human`，可指定 `--actor ai` 和 `--actor-id`。MCP 调用 `invaria_bindings_preview`、`invaria_bindings_import` 和 `invaria_resolutions_import` 时，写入者为 AI。转交人工的决定和人工业务裁决需要由人工继续处理。

## 在新环境复用已审裁决

`invaria.bindings.json` 描述业务前提。`resolutions export` 生成的 `invaria.resolutions.json` 保存当时的裁决、归因和摘要。将两者一起审阅，确认可信后才能用来复现。归档也包含当前项目其他非待处理裁决，提交前请检查敏感内容。

```sh
node "$CLI" resolutions export --root "$PROJECT"
node "$CLI" sync --init-from-repo --root "$CLEAN_PROJECT"
node "$CLI" resolutions import --root "$CLEAN_PROJECT"
```

新项目需要相同的源码、绑定、分析配置和适用的插件。归档导入只核对**已成功同步的世代**，不会自动更新工作区。用 `--generation-id` 可以锁定该世代。可指定项目内文件路径，或用 `--ref REV` 从指定 Git 版本取归档。归档最大 12 MiB。已标为过期的记录跳过，仍声称有效但依据已变、位置未知或与本地裁决冲突的记录会令整批回滚。旧版导出文件如缺少 `claimDigest`，请在受信原状态上重新导出。摘要用于检测内容变化，无法认证作者。

`pr` 在两侧分别重验内部裁决，报告 `resolutionsBecameStale`。业务绑定或默认归档发生变更会单列审批要求。候选提交无法自行批准新声明。干净 CI 默认不加载归档，只有受信工作流显式设置 `INVARIA_USE_BASE_RESOLUTIONS=true` 才从基准 Git 提交恢复，详见[业务仓接入](gate/consumer.md)。

[Saleor 实测](business-validation.md)给出已核对的库存查询、Stripe 事件分派、仅确认部分类型的 GraphQL 回调，以及一次真实上游改动的回放。
