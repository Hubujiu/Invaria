# 从 0.7 迁移到 0.8

Invaria 0.8 将 L2 源码操作、L1 架构判定、L3 业务解释交给调用方 AI。CLI 负责提供核对问题、读取本地源码、比较版本和重放引用。**没有自动架构门禁。** 已将 npm 包版本设为 `0.8.0`，仍保留 `private: true`。

源码分支还提供一项[可选的 TypeScript / Python 索引实验](docs/evaluation/index.md)。只在反复定位同一快照里的定义时考虑启用。实验命令通过单独入口运行，不会恢复 0.7 的门禁，也不随默认 CLI 打包。

## 已接入的项目

1. 先查找对 `sync`、`check`、`pr`、`watch`、`bindings`、`effects`、旧版 MCP 工具名和 `.invaria/state.sqlite` 的依赖。需要继续执行旧版门禁时，将工具和工作流固定在[最后的 0.7 提交](https://github.com/Hubujiu/Invaria/tree/2c430d88ac551133351e3e3a5d8aab63e73bf16a)，保持既有审批条件。
2. 在新版本上将问题、允许访问的目录、可信规则与版本交给 AI。按照[命令说明](docs/usage.md)先获取 `snapshot`。AI 读完代码后输出带位置的报告，使用 `verify --show` 检查证据。需要审查的项目继续通过独立流程确认模型推断、授权与风险。
3. `verify` 成功仅保证当前快照中的引用可读。**请勿将旧脚本的 `check` 直接替换成 `verify`。** 旧命令仍会以 2 退出，错误代码为 `UNKNOWN_COMMAND`。保留的 `compiler/cli.mjs` 入口只转发到新版 CLI。
4. 新版不读取或迁移旧状态，也不删除历史裁决与输出目录。请按源码敏感级别保管现有状态、报告、策略和审批历史。旧记录不会自动成为新报告的证据。

| 0.7 的工作 | 0.8 的做法 |
| --- | --- |
| `sync`、解析插件、增量数据库 | `files` 选定范围。每次读取重新计算摘要。可选本地 `--ref` |
| `find`、`search`、`read`、离线地图 | `search` 字面量定位，`read` 与 `context` 获取源码 |
| `effects`、`route`、`triage`、业务绑定 | `guide` 提供问题和方法。由 AI 查操作、所有权和路径，报告未知 |
| 模型提供方、裁决和自动重分析 | 由现有 AI 客户端管理模型与上下文。`STALE_SNAPSHOT` 触发重新取证 |
| `pr`、`check`、SARIF、HTML 与放行策略 | `diff` 查看两侧，`verify` 核对引用。审批与发布由项目自己的流程负责 |

需要同时保留两版时，在含历史的工具仓库运行下列命令。

```sh
git worktree add --detach ../Invaria-0.7 2c430d88ac551133351e3e3a5d8aab63e73bf16a
```

旧版完整源码、锁文件、测试、插件协议和验收材料留在该提交。可参照[原交接说明](https://github.com/Hubujiu/Invaria/blob/2c430d88ac551133351e3e3a5d8aab63e73bf16a/HANDOFF.md)安装旧依赖。新 CLI 无需旧环境。

## 本仓库的维护入口

- [方法与输入定义](src/tools.mjs)同时用于 CLI 参数检查、`--describe` 和 [MCP](integrations/mcp/server.mjs)。[命令入口](src/cli.mjs)处理标准输入、帮助和退出码。
- [指引](src/guide.mjs)和 [AI 使用说明](skills/invaria/SKILL.md)解释各层应核对的问题。遇到新的语言或框架，优先补充可复核的读码步骤和样例。
- [快照](src/snapshot.mjs)只读取选定的工作区文件或本地 Git 对象。[取证方法](src/evidence.mjs)处理行列、分页、批量引用、差异和报告重放。根目录的 [invaria.json](invaria.json) 是可供读者核对的本项目约束。CLI 不自动载入它。
- `npm run verify:all` 运行当前测试、示例、离线回答回放和本地基准。`npm run test:coverage` 查看生产入口覆盖。跨版本成本比较与公开仓库抽样见[实测说明](docs/evaluation/README.md)。

[仓库工作流](.github/workflows/invaria.yml)用基线提交检查拟合并树、范围和误提交的本地状态。另一个无持久化 Git 凭据的 runner 测试候选 CLI。涉及工具、评测或策略等路径时，仍要求 `invaria-policy` 环境审批与 `required` 检查。保护规则和审查人由仓库管理员配置，见[只读核对步骤](scripts/github/README.md)。本地通过测试不代表远端已有保护。
