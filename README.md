# Invaria

**全仓架构分析与治理 CLI** · `0.9.0-m1.1` 试点

Invaria 把源码、架构约束和经独立复核的实现事实放在同一份本地索引里。外部 Agent 解释代码，CLI 验证证据、跟踪版本、执行规则，并从已保存的事实生成可复查的图和报告。换一个会话可以沿用仍然有效的结论。

[操作手册与完整演示](docs/usage.md) · [给 Agent 的说明](skills/invaria/SKILL.md) · [版本交接](HANDOFF.md) · [冻结基准](eval/m1/README.md) · [M1 实测](docs/evaluation/m1.md) · [复现实验](eval/run/README.md)

## 在本机跑一次检查

在工具源码仓库根目录执行。需要 Node.js 24.8+，Git 仓库还需本地 Git。先安装两项锁定的解析依赖，之后可离线运行。

```bash
npm ci --ignore-scripts --no-audit --no-fund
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

## 如何协作

| 工作 | 接口 | 能确认什么 |
|---|---|---|
| 建立与更新全仓索引 | `sync`、`status`、`coverage`、`changes` | 代码版本、目录、文件去向、解析缺口、依赖及变更键 |
| L1 执行架构约束 | `check` | 可信策略下的禁止导入和资源所有者写入规则。违规与未决分别列出 |
| L2 找到实现并核对条件 | `queue`、`task`、`find`、`inspect`、`anchors`、`context` | 直接写入待查点、精确声明与证据。Agent 负责理解语义 |
| L2 管理可信事实 | `claim submit/list/show/approve/reject/revoke` | 提议、独立签名复核、证据状态、失效原因和历史 |
| L3 复用已确认的知识 | `graph`、`export` | 导入、重导出和已审有条件写入的路径、违规报告、Markdown 与 Mermaid |

只有 `check` 可以用作试点门禁。退出 `0` 表示可证明通过，`1` 表示存在违规，`2` 表示执行失败，`3` 表示证据不足。`verify` 只复核引文。`sync` 成功、没有任务、没有图边都不能证明合规。

## 试点范围

- CLI 默认索引整个工作树或指定本地提交，包括没有 `src` 的项目。持久化状态在仓库外。JS、MJS、TS、JSX、TSX 与 Python 有结构解析支持。其他文件按类型列出缺口，语法覆盖与语义完成度分开统计。
- M1 的语义事实限于有证据链的直接写入请求。图中的静态依赖不能证明运行时调用或最终落盘。完整 DI、路由、ORM、数据流、影响闭包、多变体和历史生产门禁尚未迁移。
- 工具没有内置模型、后台 Agent 或网络分析服务。目标代码不执行。索引含可读取的原文和审核记录，请按源码敏感级别保管，外部模型和审阅权限由操作者管理。
- `--src` 保留 Core 的选区读取。`diff` 和 [stdio MCP](integrations/mcp/server.mjs) 沿用只读选区接口。生产依赖旧门禁的项目继续固定原版本，试点单独建库。

## 验证

```bash
npm run verify:all
npm run test:coverage
(cd eval/m1 && sha256sum --check --quiet SHA256SUMS)
python3 eval/m1/score.py --controls
```

这些命令检查本地接口、引用回放和评分器控制项。跨仓、连续提交、独立 Agent 与实际资源测量按 [M0/M1 评测流程](eval/run/README.md) 单独运行。历史数据分列于 [main](docs/gate/README.md)、[Core](docs/evaluation/README.md) 与 [Phase 1](docs/evaluation/index.md)。
