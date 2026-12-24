# Invaria

让 AI 带着源码证据回答问题。Invaria 是一个本地只读 CLI，提供分层指引、文本检索、批量取证、版本对比和引用校验。**调用方 AI 负责 L2 源码操作、L1 架构边界与 L3 业务路径的判断。**

需要 Node.js 24.8 或更新版本，读取历史提交时还需 Git。零 npm 依赖，无需初始化项目、启动服务或配置模型密钥。CLI 不执行目标代码，不上传源码，不创建 `.invaria`。

[命令与报告格式](docs/usage.md) · [给 AI 的操作说明](skills/invaria/SKILL.md) · [实测与边界](docs/evaluation/README.md) · [从 0.7 迁移](HANDOFF.md)

## 两分钟试用

从本仓库根目录运行。这几条命令都可以断网执行。

```sh
node src/cli.mjs guide L2 --pretty
node src/cli.mjs files --root examples/market --src src,invaria.json
node src/cli.mjs search '同一订单重试' --root examples/market --src src,invaria.json --context 2
node src/cli.mjs context --root examples/market --src src,invaria.json \
  src/inventory/index.ts:5-12 src/inventory/receipts.ts:4-12 src/inventory/balance.ts:7-12
npm run demo
```

`npm run demo` 展开一份[已写好的 AI 报告](examples/market.review.json)及其原文，不会启动模型。示例回答了“同一订单重试还会扣库存吗”。`reserve` 在命中同一请求的凭证时提前返回。只要第一次的凭证仍在该进程内，相同请求顺序重试就不会再次进入扣减库存的 `hold`。跨进程、崩溃恢复和支付幂等性仍需另查。

源码仓库另有[三种语言中的读写方向](examples/operands.review.json)和 [Saleor 缺货时是否写回库存](test/saleor/decrease.review.json)两份报告。后者区分了两个同名方法，也说明了仅凭源码切片无法确认的权限与事务结果。

```sh
node src/cli.mjs verify --root examples/operands --input - --show --pretty < examples/operands.review.json
node src/cli.mjs verify --root test/saleor --input - < test/saleor/decrease.review.json
```

## 交给 AI 使用

在工具仓库执行 `npm link --offline --ignore-scripts` 可将命令放到本机 PATH。也可以直接使用绝对路径 `node /path/to/Invaria/src/cli.mjs`。将以下任务交给有本地命令执行能力的 AI，把路径和问题替换为自己的。

> 请用 Invaria 分析 /path/to/project 中的订单重试。先读 `invaria guide`，在 src 和 invaria.json 中查找入口、所有者和实际库存写入。用同一快照分批取证。解释哪些条件下会再次扣减，并给出具体文件和行号。将判断与未知项写成 JSON，运行 `invaria verify --input - --show`，再用简洁的文字回答。不要运行目标项目。

| 命令 | 能拿到什么 |
| --- | --- |
| `guide [L1\|L2\|L3]` | AI 各层要回答的问题、取证步骤、报告示例 |
| `files` | 选定范围、快照摘要、文件清单和字节数 |
| `search QUERY` | 字面量命中的文件、行列与可选上下文 |
| `read FILE [LINE]` | 源码及可复用的引用，支持按列读取长行 |
| `context FILE:3-8 OTHER:15` | 指定顺序的多段源码，最多 240 行、32 KiB |
| `diff BASE [--ref HEAD]` | 新增、删除和修改的文件，两侧各自的快照和行段 |
| `verify --input - [--show]` | 检查报告结构、快照和引用位置，按需还原原文 |

`--root` 指向目标仓库，`--src` 默认选取 `src`，可显式列出多个文件或目录。`--describe` 返回工具契约。CLI 默认输出紧凑 JSON。可选的 [stdio MCP 适配器](integrations/mcp/server.mjs) 复用这七个方法，读取范围由启动者固定。

## 升级和验证

**0.8 是一次不兼容升级。** 旧版的语言插件、规则引擎、自动门禁、模型提供方、SQLite 状态库与离线地图已退出当前版本。旧命令 `check` 不会被映射为 `verify`。新命令返回 `semantics: "unchecked"`，引用存在不代表判断正确。需要继续使用旧门禁的项目可固定到 [0.7 交接提交](https://github.com/Hubujiu/Invaria/tree/2c430d88ac551133351e3e3a5d8aab63e73bf16a)。

```sh
npm ci --offline --ignore-scripts
npm run verify:all
```

`verify:all` 执行当前接口测试、示例回放、冻结判断比对与本地基准。历史 215 项自动分析验收保留为[原始记录](docs/gate/evidence/eval-v3.json)。

运行代码从 37,575 行降至 675 行，包含了退出旧功能带来的缩减。同一台机器取回相同 5 段源码，从 5 次调用降至 1 次，16 轮中位耗时从 1,270.8 ms 降至 71.9 ms。详见[测量方法、43 个仓库的 AI 回放与已知误判](docs/evaluation/README.md)。
