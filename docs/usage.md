# Invaria M3 操作手册

[快速开始](../README.md) · [治理、影响与恢复](governance.md) · [条件事实与复用](semantics.md) · [完整演示](#完整演示) · [旧选区接口](#旧选区接口) · [Agent 指南](../skills/invaria/SKILL.md)

从工具源码仓库根目录执行 `npm ci --ignore-scripts`，需要 Node.js 24.8+。下面用 `node src/cli.mjs`，安装本地包后可以换成 `invaria`。`--help` 给出人读命令，`--describe` 返回 JSON Schema。`claim submit --describe` 等子命令单独返回对应的输入合同。

## 一次同步，多次查询

```bash
work=$(mktemp -d)
inspect_market() {
  node src/cli.mjs "$@" --root examples/market --state "$work/db"
}
info=$(inspect_market sync --policy examples/market.policy.json)
view=$(node -p 'JSON.parse(process.argv[1]).view' "$info")
inspect_market coverage --view "$view"
inspect_market directories --view "$view"
inspect_market files --hashes --path src/inventory --view "$view"
inspect_market find reserve hold --view "$view"
inspect_market anchors src/inventory/balance.ts --role call --view "$view"
inspect_market queue --path src/orders --view "$view"
inspect_market graph --from src/orders/checkout.ts --to src/ledger/index.ts --view "$view"
inspect_market export --format md --view "$view"
```

`sync` 初次建库，以后更新同一个库。默认状态目录为 `$XDG_STATE_HOME/invaria/m2/<根目录摘要>`，未设置时使用 `~/.local/state`。`--state` 可指定仓库外的私有目录，要求当前用户拥有且组与其他用户无权限，通常用 `0700`。M3 沿用 M2 的默认路径。保留 M2.1 用户库时，请先按[交接说明](../HANDOFF.md)制作独立副本。当同一个仓库既需要工作树又需要 Git 历史时，为两种模式指定不同目录。对 Git 模式调用 `sync`、`check` 或写入时持续传 `--ref COMMIT`，不要依赖移动的分支名。查询时可以同时传 `--ref` 和 `--view` 校验两者。

| 输出 | 含义 |
|---|---|
| `revision`、`snapshot` | Git 提交（有则提供）、当前输入范围及内容摘要。源码恢复原样时内容摘要可能相同 |
| `g`、`k` | 索引代和知识修订号。源代码或策略变更推进索引代。提交、审核、撤销、失效、重定位推进知识修订 |
| `view` | 索引、规则、解释器格式、来源历史和知识修订共同确定的视图。一次操作链固定同一值 |
| `freshness` | `verified` 表示本次核验过输入。`as-of` 表示读取已存视图，外部工作树可能已经变化 |
| `parsed`、`parsedFiles`、`gaps` | 本次成功解析数、当前已解析文件总数、其余条目按原因分类 |
| `coverage.semantics` | 分列策略义务、Agent 登记与语法候选，按状态、谓词、风险和模块拆分。`open` 包括尚未形成任务的未知实现 |

默认索引保存一个当前视图及事实事件历史。新视图提交后，使用旧 `--view` 的查询会报 `VIEW_CHANGED`，不会自动改读最新数据。保留旧版本供并行查询时请用独立状态目录。初次无库时不带视图的普通查询可触发建库。已有库时，导航和投影读取已存版本，`files/search/read/context/verify` 不带视图时会同步工作树。需要判断当前输入时明确使用 `sync` 或 `check`。

### 清单与增量更新

- Git 工作树包含跟踪文件和未被忽略的未跟踪文件。删除条目有单独状态。`coverage.ignored` 列出忽略范围。固定提交枚举整棵 Git 树。普通目录递归枚举，跳过 `.git`、`.invaria`、`node_modules`、`__pycache__` 等本地生成目录并列出原因。
- 链接、子模块、受限名称、不可读对象、二进制、LFS 指针和过大内容单列。不会跟随链接读取目标。单文件读取上限 12 MiB，结构解析上限 1 MiB，另有深度和节点数限制。受限项的标识可能来自元数据，不能作为源码证据。清单不完整、Git 索引未合并或无法安全读取时命令可报错。
- JS 系列使用 Babel，Python 使用 Tree-sitter WASM。保存声明、坐标、切片索引、导入请求及可唯一确认的依赖。包映射、动态装载、无法确定的再导出保留缺口。未支持语法的普通 UTF-8 文本仍可读。状态含源码，受限文件名清单无法保证排除所有秘密。
- 工作树重新清点并核对字节。固定 Git 版本复用未变化的对象。只重新解析变化文件，路径集合发生变化时重算相关解析结果。`changes --since N` 按键列出此后最近一次变动。键包括文件、名称、签名、主体、解析、配置和策略，`invalidated` 统计键，`stale` 统计失效事实。文件级依赖可能导致保守撤回。
- 发布在 SQLite WAL 事务内进行，写入检查视图，读取固定一个快照。`sync --full` 在原知识历史上强制重算结构。新建空库不会自动恢复审阅记录。使用 `backup`、独立固定的摘要和 `restore` 在新目录复验历史。操作方法与信任边界见[治理工作流](governance.md)。

### 取证与投影

`find NAME...` 接受 1–20 个不同名称，`--owner ClassName` 指定词法父链。默认给出位置和 ID，`--details` 补充字节范围和签名摘要。`--source full|signature|body` 批量取片段。`inspect ID --part body --anchors` 可按唯一 ID 取得代码及锚点。重载或同名项必须确认文件、父链和签名，只有 `group` 时不得猜选唯一 ID。`anchors FILE [--role call]` 查询语法位置，超长内容会标明截断。`resolve NAME --owner CLASS --implementation --signatures` 可筛选有实现体的声明，再看签名片段。用返回的完整 `locator` 登记任务。`refs ID --candidates` 增补未核实的调用位置，翻页要固定 `--view`。

AST 的 `span` 按一基 UTF-16 行列，终点不含。`bytes` 从 0 起，终点不含。`context` 使用的可读行列引用包含两端。例如 `a.ts:2:3-5` 取第 2 行第 3 至 5 列。不要把 AST 末列直接当成文本引用末列。JS、TS 的索引读取也识别 U+2028 与 U+2029。

`graph` 和 `export` 接受 `--from A --to B`。可用文件路径，或把 `claim list` 中的 `subject`、`target` 直接作为两个端点。显式 `symbol:ID` 消除与文件名的冲突。图中以 `symbol:`、`node:`、`file:` 起始的实际文件名加 `file:` 前缀。文件查询给出深度限制内的一条最短静态路径，默认 8 跳。符号间只查直接关系或经审核的组合路径。`--context KEY` 限定语义场景，图不再混入静态文件边，规则仍用完整范围。`pathTruth: TRUE` 仅指存在已证路径。没有证据时为 `UNKNOWN`。`export` 同时提供完整规则结果，`--format md` 输出 Markdown 与 Mermaid。分页默认最多 250 条边，检查 `truncated` 和 `nextOffset`，同一 `--view` 下翻页。使用窄路径查询可避免每次向 Agent 返回整图。

## L1 策略与 CI

`--policy` 传入操作者控制的仓库外常规文件，要求属主为当前用户、组与其他用户不可写、无软链接或硬链接。首次指定后路径固定。受检目录里的 `invaria.json` 不会自动成为基准。CI 从可信基线或外部受控配置取策略，避免使用待审提交中的规则、签署身份或工具脚本来验证它自身。

[库存策略](../examples/market.policy.json) 使用 `schema: 4`。模块值为单个相对目录、文件或其数组。范围支持字面路径、`path/**`、`**`。`forbidImports` 判断源范围至目标范围或 `node:…` 的直接静态请求，可通过 `except` 指定例外文件。`ownerWrite` 通过 `文件#词法名称` 绑定资源，约束直接请求写入的模块。`public` 仅记录入口提示。`entrypoints` 执行跨模块入口限制。可按 `requiredVariants` 增加结构变体，必检的 `default` 始终保留。缺少其他必需变体或相应语义时保留缺口。完整的七类规则和变体示例见[治理工作流](governance.md)。

| `check` 与 `pr` 退出码 | 结果 | 处理 |
|---|---|---|
| 0 | `TRUE / pass` | 所有适用规则已证明成立 |
| 1 | `FALSE / blocked` | 至少有一个确定反例，其他未知项仍保留 |
| 2 | 运行或输入错误 | 中断并修正，不生成合规结论 |
| 3 | `UNKNOWN / review` | 无受信规则、范围为空、映射缺失或证据不足。不得放行 |

`staticTruth` 只使用结构信息。`truth` 还考虑已签署且适用的写入见证。一处已确认的越权写足以推翻规则。没有发现越权写无法证明不存在。只有资源绑定唯一、范围非空且完整、所有可能写入者都属于规定模块时，试点所有者规则才可证明成立。

```bash
# 使用 CI 已提供的可信工具、外部策略、私有状态目录和本地提交。
node "$TRUSTED_CLI" check --root "$REPO" --ref "$COMMIT" \
  --policy "$TRUSTED_POLICY" --state "$STATE_DIR" > "$REPORT_FILE"
```

将检查的真实退出码交给 CI。新状态没有旧审阅结论。`check` 会在输出前重新核验受检版本与策略。无论是否打印报告，只有 0 可以放行。`pr BASE HEAD --policy "$TRUSTED_POLICY"` 使用临时索引比较两个本地提交，需要带入历史时再传 `--bundle`、`--digest`。旧版独有规则仍由既有门禁负责。

## 完整演示

这里演示兼容的直接写入协议。需要任务登记、按角色审批、组合摘要与增量失效时，使用[语义工作流](semantics.md)或运行 `npm run demo:m2`。完整治理的自动演示用 `npm run demo:m3`。

以下四段 Bash 在工具源码仓库根目录、同一 shell 顺序执行。只改动临时示例。演示用本机临时密钥模拟两个角色，验证机器流程。实际审核由不同的受权持有人独立完成。不要把私钥、状态库或密钥内容交给不受信的 Agent。

### 1. 准备隔离的示例、公开身份和策略

```bash
umask 077
trial=$(mktemp -d)
cp -R examples/market "$trial/work"
node --input-type=module - "$trial" <<'JS'
import {generateKeyPairSync} from 'node:crypto'
import {readFileSync,writeFileSync} from 'node:fs'
const dir=process.argv[2]
const policy=JSON.parse(readFileSync('examples/market.policy.json'))
policy.principals={}
for (const role of ['analyst','reviewer']) {
  const {publicKey,privateKey}=generateKeyPairSync('ed25519')
  writeFileSync(dir+'/'+role+'.pem',privateKey.export({format:'pem',type:'pkcs8'}),{mode:0o600,flag:'wx'})
  policy.principals[role]={role,publicKey:publicKey.export({format:'der',type:'spki'}).toString('base64')}
}
writeFileSync(dir+'/policy.json',JSON.stringify(policy),{mode:0o600,flag:'wx'})
JS
trial_cli() {
  node src/cli.mjs "$@" --root "$trial/work" --state "$trial/state"
}
trial_view() {
  trial_cli status | node -p 'JSON.parse(require("node:fs").readFileSync(0)).view'
}
trial_cli sync --policy "$trial/policy.json"
result=0
trial_cli check || result=$?
test "$result" -eq 3
```

### 2. 找到直接越权写入

```bash
cat > "$trial/work/src/orders/overwrite.ts" <<'TS'
import { stock } from '../ledger/index.ts'
export function overwrite(sku: string) { stock.set(sku, 0) }
TS
trial_cli sync
v=$(trial_view)
result=0
trial_cli check --view "$v" || result=$?
test "$result" -eq 1
trial_cli queue --path src/orders/overwrite.ts --view "$v" > "$trial/tasks.json"
task_id=$(node -p 'require(process.argv[1]).items[0].id' "$trial/tasks.json")
trial_cli task "$task_id" --view "$v" > "$trial/task.json"
trial_cli context src/orders/overwrite.ts:1-2 src/ledger/index.ts:2-6 --view "$v"
```

当前 `ordersNoLedger` 已因导入违规被阻断。`onlyInventoryWrites` 还是未知。核对 `stock` 的实际声明、导入和调用，确认这里是对同一对象的直接变更。其他场景必须逐条复核，不能把队列命中当作写入。

### 3. 提交提议，独立审核后查看投影

```bash
node - "$trial/task.json" > "$trial/batch.json" <<'JS'
const item=require(process.argv[2]).template
item.condition='执行 overwrite(sku) 且进入该调用时'
item.reason='直接对从 ledger 导入的 stock 调用 set。实际调用次数与先前库存未知。'
console.log(JSON.stringify({batch:[item]}))
JS
trial_cli claim submit --input - --expect-view "$v" --request order-1 \
  --key "$trial/analyst.pem" < "$trial/batch.json" > "$trial/receipt.json"
claim_id=$(node -p 'require(process.argv[1]).receipt.ids[0]' "$trial/receipt.json")
v=$(trial_view)
trial_cli claim show "$claim_id" --view "$v"
trial_cli claim approve "$claim_id" --reason '独立核对对象绑定，调用在订单模块内，库存模块没有参与本次写入' \
  --expect-view "$v" --request review-1 --key "$trial/reviewer.pem"
v=$(trial_view)
a=$(node -p 'require(process.argv[1]).template.subject' "$trial/task.json")
b=$(node -p 'require(process.argv[1]).template.target' "$trial/task.json")
trial_cli export --from "$a" --to "$b" --format md --view "$v"
```

两个规则现在都有各自的违规证据。只有 `review=confirmed`、`applicability=current`、`evidenceStatus=valid` 同时成立的事实会生效。审核者不能是提交者。不同身份须有不同的 Ed25519 公钥。提交用 `analyst`，审核用 `reviewer`。`both` 也不得自审。生产持有人分别生成私钥，只交付 SPKI DER 的 Base64 公钥给策略维护者。CLI 从仓库外私有文件读取 PKCS#8 PEM 私钥，以该主体签署请求。不要把私钥放入 JSON。

每批 1–16 个不同的任务，任何一项不合格则整批拒绝。机器核对当前视图、权限、任务、目标、完整证据链、字节与摘要。语义由独立审核者判断。`claim reject` 驳回提议，`claim revoke` 撤销已确认的事实，参数和 `approve` 相同。重试相同请求时保持原来的参数、原始 `--expect-view`、身份和 `--request`。不同操作使用新请求号。出现 `VIEW_CHANGED` 时先重新取证。

### 4. 验证失效

```bash
cat > "$trial/work/src/orders/overwrite.ts" <<'TS'
export function overwrite(sku: string) { return sku }
TS
trial_cli sync
trial_cli claim show "$claim_id"
result=0
trial_cli check || result=$?
test "$result" -eq 3
```

旧证据现在标记 `stale`。导入违规已修复，写入规则回到未知。回滚源码也不会恢复旧授权。只改无关文档时可复用原事实。可唯一定位且语法不变的空白或注释调整会记录重定位。处理结束后按本机私有材料清理流程处置 `$trial`。

## 旧选区接口

仅在取证命令上显式传 `--src`、`--include` 或 `--exclude` 才切换到 Core 选区快照。`diff` 和未指定 `--state` 的 MCP 走选区。它们的摘要不能与全仓索引混用。选区不能设置 `--view`、`--state`，也不能提交治理事实。下面的命令保留已有的引用报告用法。


### 选区取证

以下示例让 AI 判断一次订单重试是否会再次预占。`files` 返回的摘要绑定整个选定范围。脚本用 Node 读取摘要，后续命令在源码变化时会报错。

```sh
invaria_market() { node src/cli.mjs "$@" --root examples/market --src src,invaria.json; }
node src/cli.mjs guide L3 --pretty
SNAPSHOT=$(invaria_market files --limit 1 | node -p 'JSON.parse(require("node:fs").readFileSync(0)).snapshot')
invaria_market search reserve --locations --snapshot "$SNAPSHOT"
invaria_market read src/inventory/index.ts 5 --lines 8 --snapshot "$SNAPSHOT"
invaria_market context --snapshot "$SNAPSHOT" src/inventory/receipts.ts:1-12 \
  src/inventory/balance.ts:1-12 src/orders/checkout.ts:1-7 invaria.json:5-14
```

AI 需要核对请求标识、相同订单下的参数冲突、保存凭证前后的顺序、扣减发生的分支和声明的所有者。读到 `stock.set` 仍要跟进 `stock` 的实际声明。没有运行时资料时，保留跨进程和故障恢复的未知项。

### 引文报告约定

下方 JSON 可直接从终端送入 `verify`。摘要对应仓库随附的原样示例。实际任务应当使用取证时的摘要，逐条写明结论成立的条件。更多示例见[完整订单分析](../examples/market.review.json)与[三语言读写分析](../examples/operands.review.json)。

```sh
node src/cli.mjs verify --root examples/market --input - --show --pretty <<'JSON'
{
  "src": "src,invaria.json",
  "snapshot": "bKhYvaLFKKWpRdnckIaXTksxy+u+uYjKNHjI/PPySJA=",
  "question": "相同请求的顺序重试会再调用 hold 吗？",
  "claims": [{
    "layer": "L3",
    "text": "如果同一订单、商品和数量的凭证仍在内存中，reserve 会在 hold 之前返回。",
    "evidence": ["src/inventory/index.ts:5-12", "src/inventory/receipts.ts:1-12"]
  }],
  "unknowns": ["缺少跨进程共享凭证的证据。"]
}
JSON
```

- `question`、`snapshot`、`claims`、`unknowns` 必填。范围选项可以随报告保存，也可从命令行传入。每个参数只能出现一次。`root` 只能由启动者设置。
- `claims` 和 `unknowns` 分别最多 64 项。每个判断必须有 `layer`、`text` 和 1–20 条原文位置。L2 说明源码操作，L1 核对架构边界，L3 解释业务路径。只需回答有依据的层。允许 `claims: []`，此时至少要写一项未知。
- `verify` 复读当前选定范围，核对摘要、格式、行列边界和非空引文。完全相同的引用只计一次，合计最多 240 行、32 KiB。`--show` 附上 `report` 及 `items` 原文。`semantics: "unchecked"` 表示结论、引用相关性、覆盖程度和权限仍须读者核实。
- 新快照须重新取证。只改报告里的摘要会掩盖代码变化。需要治理时，请回到全仓视图，重新取证并通过独立审核。

### 共享的读取命令

运行 `node src/cli.mjs --help` 浏览命令，`node src/cli.mjs read --help` 查看单项参数。`--describe` 返回全部工具定义，`verify --describe` 只返回一个工具的参数顺序、说明和输入 JSON Schema。选区命令成功时输出一份紧凑 JSON。`--pretty` 便于人读。`--json` 可省略。帮助及版本为纯文本。

| 命令 | 用法和结果 |
| --- | --- |
| `guide [L1\|L2\|L3]` | 返回各层核对问题、操作顺序、报告模板。不读项目 |
| `files [--hashes]` | 返回 `roots`、整个范围的字节总数 `bytes` 和文件列表。可选十六进制 SHA-256 |
| `search QUERY` | 按字面量逐行搜索，默认忽略大小写。`--sensitive` 区分大小写。每行返回首个命中列。`--locations` 只取位置。`--context 0..8` 展开前后行。超过预览长度时返回命中行的局部、列引用和 `truncated` |
| `read FILE [LINE]` | 从指定行读到页末或文件末。默认第 1 行起 30 行，`--lines 1..120`，上限 32 KiB。`cite` 可直接引用，`nextLine` 表示可继续读。`--column N` 只读一行的一段，约 512 个 UTF-16 单元，`nextColumn` 用于续读 |
| `context RANGE ...` | 按输入顺序取 1–20 个片段，合计最多 240 行、32 KiB。每个片段返回 `cite` 和 `source` |
| `diff BASE [--ref HEAD]` | 返回改动文件及前后行段。默认比较本地 Git 提交和工作区 |
| `verify --input - [--show]` | 从标准输入接收 AI 报告，输出三层判断数、未知项数、引用数和校验边界 |

行号、列号从 1 起算，区间包含两端。`file:7` 表示第 7 行，`file:7-9` 表示连续三行，`file:7:3-10` 表示第 7 行的第 3 到第 10 列。列按 UTF-16 代码单元计，不能拆开代理对。识别 LF、CRLF 和 CR。原文保留片段内部换行，去掉片段末尾的行分隔符。空文件没有第 1 行。

`files`、`search`、`diff` 可用 `--path src/sub` 限定结果到一个目录或文件，快照范围不变。`total` 是筛选后的总条数。`--limit` 每页 1–50 条，默认 10。将返回的 `nextOffset` 作为下次的 `--offset`，字段消失表示已到末页。

### 选区的范围和快照

- `--root DIR` 默认为当前目录。`--src` 默认为 `src`。可列出最多 64 个互不重叠的仓库相对路径，用逗号分隔，比如 `--src src,lib,invaria.json`。分隔符使用 `/`。单独的 `--src .` 才从根目录选取。
- `--include '**/*.py' --exclude '**/{test,tests,migrations}/**'` 使用 Node 的 `path.posix.matchesGlob` 匹配相对文件路径。用引号避免 shell 展开。`missing` 列出没有选中任何文件的指定路径。超出范围的文件不会被读出。
- 每次调用都会对选定文件重新读取和计算摘要。`snapshot` 绑定路径范围、筛选表达式、文件路径和原始字节摘要。使用 `--ref` 时还绑定解析后的提交号 `revision`。`--snapshot DIGEST` 要求完全匹配，包括未引用文件的变化。相同范围和内容恢复后可得到同一摘要。摘要不记录变更历史或作者。
- 工作区包括未跟踪和被 Git 忽略的文件，也会读到子目录中已检出的其他仓库内容。默认跳过 `.git`、`.invaria`、`.env`、`.env.*`、`node_modules`、`__pycache__`。其他隐藏文件可能包含敏感信息。请先选择允许提供给调用方的最小范围。选中的符号链接等非普通文件会报错。读取 Git 提交时也会拒绝选中的子模块。含 NUL 或非 UTF-8 文件纳入指纹并标记 `binary`，跳过搜索，拒绝文本引用。
- 路径名须为 UTF-8，各段首尾不能有空白，不支持控制字符、反斜杠或冒号。文件名含逗号时可选择上级目录，再用 `--path` 缩小列表或搜索结果。此时整个选定目录都参与快照。
- 单个快照最多 10,000 个文件、64 MiB、每文件 12 MiB、路径深度 80。超限时请缩小 `--src` 或筛选。工作区没有跨文件的原子快照保证。对仍在修改的代码，优先用本地已有的固定 Git 提交。

### 比较改动

```sh
node src/cli.mjs diff HEAD --src src
node src/cli.mjs diff HEAD~1 --ref HEAD --src examples/market/src --path examples/market/src/inventory
```

在有相关历史的 Git 仓库中使用。`base.revision` 与 `base.snapshot` 属于旧版本，顶层字段属于目标版本。两边都显式传相同的 `--src`。对 `before` 使用 `context` 加 `--ref` 旧提交和 `--snapshot` 旧摘要。对 `after` 使用目标的范围、版本和摘要。两个版本分别写报告。比较工作区时，目标一侧不传 `--ref`。

返回 `added`、`removed` 或 `modified`。只比较路径和字节。改名表现为删除和新增，权限位变化不计。每个文本文件去掉两端相同的完整行，剩余的一个范围可能覆盖多处编辑及未改的中间行。某一侧没有对应行或文件为二进制时，该侧没有行号。过长的范围可拆成几次 `read`。

### 选区调用与退出码

```sh
node src/cli.mjs search --root examples/market --src src \
  --input '{"query":"stock.set","context":1,"limit":2}'
```

`--input -` 读取单个 UTF-8 JSON 对象，标准输入最多 512 KiB。也可直接使用 `--input '…'`。拒绝重复 JSON 键、未知字段和参数冲突。失败时标准错误输出 `{"error":{"code":"…","message":"…"}}`，标准输出为空。

| 退出码 | 处理方式 |
| --- | --- |
| 0 | 工具完成。检查 `missing`、`binary`、`truncated`、分页和返回的原文后再作判断 |
| 1 | `STALE_SNAPSHOT` 需重新取证，`INVALID_CITATION` 需核对可读范围、文件、行列和原文 |
| 2 | 命令、参数、读取或资源限制错误。根据 `error.code` 修正后重试 |

## 可选的 stdio MCP

全仓只读模式先由操作者完成 `sync`，或让 `watch` 持续发布。启动参数使用 `--root /path/to/project --state /private/state`。客户端只能读指定仓库的已发布视图，不能切换版本、改变范围、签署或运行门禁。通过 `tools/list` 获取工具，查询固定 `view`。全仓状态包括可读源码和审核信息，按项目授权提供。

以下为保留的选区模式，先把绝对路径替换为实际位置。

```json
{
  "mcpServers": {
    "invaria": {
      "command": "node",
      "args": ["/path/to/Invaria/integrations/mcp/server.mjs", "--root", "/path/to/project", "--src", "src,lib"]
    }
  }
}
```

工具名为 `invaria_guide`、`invaria_files`、`invaria_search`、`invaria_read`、`invaria_context`、`invaria_diff` 和 `invaria_verify`。参数直接使用 JSON 对象，省略 `root` 和 `src`。启动者固定这两项。允许在这些路径内使用 `ref` 访问本地历史。客户端可读 `structuredContent`，工具执行失败时 `isError` 为真。

只在受信任的本机环境使用。指向本地 Git 仓库时应同时信任其 Git 配置。工具不安装依赖、不检出版本、不向模型发送请求。源码是否离开本机取决于调用方。请按源码的保密要求处理输出、客户端日志和报告。
