# Invaria

**全仓架构分析与治理 CLI** · `0.11.0-m3.0`

Invaria 把源码、架构约束和经独立复核的实现事实放在同一份本地索引里。外部 Agent 解释代码，CLI 验证证据、跟踪版本、执行规则，并从已保存的事实生成可复查的图和报告。换一个会话可以沿用仍然有效的结论。

[操作手册](docs/usage.md) · [治理工作流](docs/governance.md) · [语义与复用](docs/semantics.md) · [给 Agent 的说明](skills/invaria/SKILL.md) · [版本交接](HANDOFF.md) · [M2 实测](docs/evaluation/m2.md) · [业务盲测](docs/evaluation/m2-transfer.md) · [M3 实测](docs/evaluation/m3.md) · [复现实验](eval/m3/README.md)

## 从订单问题到 PR 门禁

用 Node.js 24.8+ 和本地 Git 在工具仓库运行。

```bash
npm ci --ignore-scripts --no-audit --no-fund
out=$(mktemp -d)
npm run demo:m3 -- --out "$out/review"
```

演示在临时仓库里建立索引，登记问题，签署并独立复核 `checkout → reserve → hold → stock`。新进程从备份恢复三跳证据和七项业务说明。随后，一个拟合并的改动绕过库存模块公共入口，旧知识随代码变化失效。恢复源码后，需要重新补证。最后撤销写入前提，观察摘要如何同步退回未知。

打开 `$out/review/before.md` 和 `after.md` 对照报告。`pr.json` 给出前后证据与影响范围，`after.sarif` 可接入代码审查工具。演示使用预写答案和临时身份。外部 Agent 的独立结果见[业务盲测](docs/evaluation/m2-transfer.md)。

## 在本机跑一次检查

安装依赖后可以离线执行。下面在同一目录直接查询库存示例。

```bash
state=$(mktemp -d)
market_cli() {
  node src/cli.mjs "$@" --root examples/market --state "$state"
}
market_cli sync --policy examples/market.policy.json
market_cli coverage
market_cli find reserve hold
market_cli graph --from src/orders/checkout.ts --to src/ledger/index.ts
market_cli export --format md
market_cli check
```

这里最后一条命令**预期退出 3**。订单模块没有直接导入台账，`ordersNoLedger` 为 `TRUE`。图中能看到间接依赖。`onlyInventoryWrites` 仍为 `UNKNOWN`，因为还有可能写入的实现没有分析。执行 [完整演示](docs/usage.md#完整演示) 可以看到违规写入从待审到生效、再因代码修改而撤回的过程。

## 从订单追到实际写请求

运行 `npm run demo:m2`。示例在临时副本中自主登记[库存问题](examples/market.semantic.json)，使用演示身份确认 `checkout → reserve → hold → stock` 的三条有条件关系。提交独立摘要后，另一进程用 `knowledge` 读取业务条件和依据，用 `effects` 还原路径。改变 `hold` 后，两条涉及该函数的事实与上层摘要一起过期。入口到 `reserve` 的事实仍然有效。即使恢复代码，也需要重新授权。

演示里的判断是预先写好的。真实使用时，外部 Agent 借助 `task show` 和精确切片分析，操作者授权的其他身份独立审阅。详见[任务、信任与失效](docs/semantics.md)。

## 如何协作

| 工作 | 接口 | 能确认什么 |
|---|---|---|
| 建立与更新全仓索引 | `sync`、`status`、`coverage`、`changes` | 代码版本、目录、文件去向、解析缺口、依赖及变更键 |
| L1 执行架构约束 | `policy show`、`check`、`pr` | 受信策略下的禁止关系、白名单、分层、方向、模块环、公共入口及所有者规则，按必检变体合并判定 |
| L2 找到实现并核对条件 | `queue`、`task show/open/take/abstain`、`inspect`、`context` | 已定义问题、额外假设、直接写入候选、精确位置与缺口 |
| L2 管理可信事实 | `review`、`claim propose/submit/show/approve/return/dispute/revoke` | 条件、证据、分级审核、冲突、传递失效与可追溯历史 |
| L3 复用已确认的知识 | `knowledge`、`resolve`、`refs`、`route`、`effects`、`graph`、`export` | 已审关系、条件摘要、静态依赖、四类图、Markdown 与 SARIF |
| 维护与交接 | `watch`、`triage`、`sync --impact`、`impact`、`history`、`backup`、`restore` | 变更、可能影响、过期审批、任务重排与新环境复验 |

`check` 检查当前输入，`pr` 在隔离目录检查提议的 Git 版本。退出 `0` 表示可证明通过，`1` 表示存在违规，`2` 表示执行失败，`3` 表示证据不足。`verify` 只复核引文。`sync` 成功、没有任务、没有图边都不能证明合规。

## 试点范围

- CLI 默认索引整个工作树或指定本地提交，包括没有 `src` 的项目。持久化状态在仓库外。JS、MJS、TS、JSX、TSX 与 Python 有结构解析支持。其他文件按类型列出缺口，语法覆盖与语义完成度分开统计。
- L2 保存调用、注入、路由、读写、数据流、映射、受限排除和摘要。只把经独立审核的直接写入用于所有者检查。注册、调用请求、事务落盘各需独立证据。已分配问题的完成率与全仓语义覆盖分开报告。结构变体仅按受信的精确别名解析。语义审批限 `default`。反向影响是复查范围，动态路径仍可能遗漏。
- 工具没有内置模型、后台 Agent 或网络分析服务。目标代码不执行。索引含可读取的原文和审核记录，请按源码敏感级别保管，外部模型和审阅权限由操作者管理。
- `--src` 保留 Core 的选区读取。`diff` 沿用选区接口。[stdio MCP](integrations/mcp/server.mjs) 可以读取固定选区，或指定 `--state` 读取已发布的全仓视图。历史接口和语言范围见[交接说明](HANDOFF.md)。M2.1 用户请在副本上验证升级。

## 验证

```bash
npm run verify:all
npm run test:coverage
(cd eval/m1 && sha256sum --check --quiet SHA256SUMS)
python3 eval/m1/score.py --controls
(cd eval/m2/frozen && sha256sum --check --quiet SHA256SUMS)
python3 eval/m2/frozen/score.py --controls
(cd eval/m3 && sha256sum --check --quiet SHA256SUMS)
npm run eval:m3
```

这些命令检查本地接口、引用回放和评分器控制项。跨仓、连续提交、独立 Agent 与实际资源测量按 [M3 评测流程](eval/m3/README.md)、[M2 评测流程](eval/m2/README.md) 与 [M0/M1 流程](eval/run/README.md) 单独运行。历史数据见 [main](docs/gate/README.md)、[Core](docs/evaluation/README.md)、[Phase 1](docs/evaluation/index.md) 和 [M1](docs/evaluation/m1.md)。
