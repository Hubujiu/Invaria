# Invaria 0.8 命令与报告

需要 Node.js 24.8 或更新版本。以下命令从工具仓库根目录运行。安装命令行入口后，可把 `node src/cli.mjs` 换成 `invaria`。

## 从问题到证据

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

## 报告约定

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
- 新快照须重新取证。只改报告里的摘要会掩盖代码变化。需要审核或签名时，请在自己的可信流程中管理版本、身份和批准。

## 查询接口

运行 `node src/cli.mjs --help` 浏览命令，`node src/cli.mjs read --help` 查看单项参数。`--describe` 返回全部工具定义，`verify --describe` 只返回一个工具的参数顺序、说明和输入 JSON Schema。命令成功时输出一份紧凑 JSON。`--pretty` 便于人读。`--json` 可省略。帮助及版本为纯文本。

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

### 范围和快照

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

在有相关历史的 Git 仓库中使用。`base.revision` 与 `base.snapshot` 属于旧版本，顶层字段属于目标版本。对 `before` 使用 `context` 加 `--ref` 旧提交和 `--snapshot` 旧摘要。对 `after` 使用目标的范围、版本和摘要。两个版本分别写报告。比较工作区时，目标一侧不传 `--ref`。

返回 `added`、`removed` 或 `modified`。只比较路径和字节。改名表现为删除和新增，权限位变化不计。每个文本文件去掉两端相同的完整行，剩余的一个范围可能覆盖多处编辑及未改的中间行。某一侧没有对应行或文件为二进制时，该侧没有行号。过长的范围可拆成几次 `read`。

### 结构化调用与退出码

```sh
node src/cli.mjs search --root examples/market \
  --input '{"query":"stock.set","context":1,"limit":2}'
```

`--input -` 读取单个 UTF-8 JSON 对象，标准输入最多 512 KiB。也可直接使用 `--input '…'`。拒绝重复 JSON 键、未知字段和参数冲突。失败时标准错误输出 `{"error":{"code":"…","message":"…"}}`，标准输出为空。

| 退出码 | 处理方式 |
| --- | --- |
| 0 | 工具完成。检查 `missing`、`binary`、`truncated`、分页和返回的原文后再作判断 |
| 1 | `STALE_SNAPSHOT` 需重新取证，`INVALID_CITATION` 需核对可读范围、文件、行列和原文 |
| 2 | 命令、参数、读取或资源限制错误。根据 `error.code` 修正后重试 |

## 可选的 stdio MCP

将以下设置用于支持本地 MCP 的客户端，先把绝对路径替换为实际位置。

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
