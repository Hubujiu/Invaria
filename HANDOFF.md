# M2 试点交接

**评测分支提示**　这里保存 `evaluation/m2-scope` 的证据与两个未通过采纳门槛的修正。日常试点仍使用 [`refactor/m2-semantics` 的 `bfd2461`](https://github.com/Hubujiu/Invaria/tree/bfd246114732863befb60345b8e866264f574d2e)。请查看[独立业务题的结果](docs/evaluation/m2.md#第二次修正的复验)，不要将定点试验的成功率推广到全仓语义。

`0.10.0-m2.1` 在全仓治理上增加[语义任务与知识复用](docs/semantics.md)。生产门禁、历史状态和现有消费者仍按原约定运行。npm 包保留 `private: true`。没有自动迁移、远程发布或内置模型。

## 选择入口

| 来自 | 现在可以复用 | 需要分开保留 |
|---|---|---|
| [main 0.7.0](https://github.com/Hubujiu/Invaria/tree/2c430d88ac551133351e3e3a5d8aab63e73bf16a) | 模块、资源、禁止导入、所有者概念，三值判定，按版本查证 | `.invaria/state.sqlite`、旧插件、全套规则、裁决、`pr`、`watch`、路由、影响分析、SARIF、网页以及对应审批条件 |
| [Core 0.8.0](https://github.com/Hubujiu/Invaria/tree/5ff41c9cdf404496374365d967ac8697caadfcfd) | 七个取证工具和窄范围 MCP，`verify` 仍只校验引文 | 需要原快照时显式传 `--src src` 和相同筛选。未指定范围的 CLI 现在使用全仓索引 |
| [Phase 1](https://github.com/Hubujiu/Invaria/tree/3d754750f26f0798d4bfdc6adda40a7e6d7443c2) | 结构检索、符号位置、锚点、解析复用和增量对照 | `src/index/cli.mjs` 是隔离的历史接口。使用新空目录，保留原缓存。历史成本复现需使用原提交 |
| [M1](https://github.com/Hubujiu/Invaria/tree/8e378fcad30a7559c64fb62efd989dceb4bd8395) | 全仓清单、两类规则、已有 schema 1 直接写请求、精确导航与路径导出 | M2 用新的 `invaria/m2/` 状态目录。保留 M1 工具和原库，重新建库与复核。启用 `questions` 或 `review` 时直接写也需要 `maintainer` 身份 |

按需从含有相应提交对象的工具仓库建立独立检出。例如保留原生产工具时可用以下命令。

```bash
git worktree add --detach ../Invaria-0.7 2c430d88ac551133351e3e3a5d8aab63e73bf16a
```

旧版锁文件、测试、插件协议与验收材料留在原提交。`compiler/cli.mjs` 只转发到新 CLI。请使用版本独立的可执行路径。

## 试点接入顺序

1. 固定工具版本、工作树或提交、外部策略和私有状态目录。`npm ci --ignore-scripts` 安装锁定的解析器。目标仓库始终只作为数据。
2. 在独立副本核对 `coverage` 的文件分母、语言、模块归属、未解析关系和未分析的语义。先运行 [库存案例](docs/usage.md#完整演示)，再把经审核的目标策略交给 `sync --policy`。
3. 检查每条规则的 `staticTruth`、`truth`、见证和缺口。只有 `check` 的退出 0 表示通过。未知必须保留复核状态。CI 验证固定提交并使用可信工具及策略。尚未迁移的规则由原门禁继续负责。
4. 先复用当前事实，检查证据和适用性。需要补证时，分析者与独立审核者分别签署。同一视图下核对图和 Markdown，变更后核对失效原因与重新入队。源文件、快照、事件、角色和策略需按同一保密等级保存。
5. 若试点结果与原有门禁冲突，保留双方的版本、规则分母和证据。不要清空状态以消除未决，不要用 `verify` 的成功代替放行。试点停止时可直接沿用原工具，保留新库供复核。

## 首次提案与事后更正

[两组独立演练](docs/evaluation/m2.md#审批后发现语义遗漏能否更正并再次复用)中，分析者的答卷完整，审批记录仍遗漏了下游需要的条件。以下做法在保留的 M2 试点上也能使用，不依赖本分支的字段提示。

1. **提交前**　核对 `task show KEY` 的主体、目标和操作。用 `--condition` 写前置条件和提前返回，用 `--reason` 写实际参数、关键变换、直接操作、先后顺序和异常处理，用 `--unknowns` 列出尚不能确认的结果。按业务问题选取所需内容。类与成员、内存赋值与持久化请求分别核对。
2. **审批前**　先独立读原文，再只看 `claim show ID` 里的记录，确认下游无需参考本轮对话也能回答原题。重要边界缺失时用 `claim return` 退回补证，保留缺口。不要从方法名或文字说明自动推断另一种关系。
3. **更正已审事实**　由有权的独立复核者核对后，对不充分的原子关系使用 `claim revoke`。立即查看 `check`、`claim list --active` 和 `effects`。旧摘要应失效。仍有独立违规证据时 L1 保持 FALSE，其他证据不足时保持 UNKNOWN。
4. **恢复复用**　在原问题上重提并独立审批。以当前有效的完整 ID 重建摘要，重新审核。用 `task history KEY` 和 `claim show ID` 对照新旧签署。让另一个会话只通过 `claim list --active` 和 `effects` 复述结论与未知，逐条核对引用。每次写操作都使用新视图和独立请求键，授权与示例见[操作手册](docs/semantics.md#授权与争议)。

## 维护入口

- [命令合同](src/commands.mjs)、[CLI](src/cli.mjs) 和 [工作区](src/workspace.mjs) 定义参数、退出码与版本访问模式。[Core 工具](src/tools.mjs) 继续服务 [只读 MCP](integrations/mcp/server.mjs)。
- [全仓清点](src/index/inventory.mjs)、[解析和坐标](src/index/parse.mjs)、[依赖解析](src/index/resolve.mjs)、[SQLite 事务](src/index/store.mjs) 维护结构。语言前端只做语法提取。
- [可信输入](src/policy.mjs)、[任务与调度](src/tasks.mjs)、[证据与摘要边界](src/obligations.mjs)、[事实](src/facts.mjs)、[审批](src/ops/claims.mjs)、[规则](src/ops/rules.mjs)、[投影](src/ops/graph.mjs) 共享同一视图。自检示例在 [invaria.json](invaria.json)，必须从受信副本显式指定。
- [M0](eval/m1/README.md) 固定输入和阈值，[M1](eval/run/README.md) 采集和复算原有结果。[M2](eval/m2/README.md) 封存定点问题、跨会话证据和连续变更，见[测评结论](docs/evaluation/m2.md)。`npm run verify:all`、`npm run test:coverage` 是本仓本地验证，不能替代跨仓、Agent 或生产验收。

[仓库工作流](.github/workflows/invaria.yml) 使用基线提交检查拟合并树、范围和误提交的本地状态。另一个无持久化 Git 凭据的 runner 测试候选 CLI 和冻结评分器控制项。涉及工具、评测或策略等路径时仍要求 `invaria-policy` 环境审批与 `required` 检查。保护规则和审查人由仓库管理员配置，见[只读核对步骤](scripts/github/README.md)。本地测试无法确认远端保护配置。
