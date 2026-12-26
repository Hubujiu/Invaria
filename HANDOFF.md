# M3 治理闭环交接

`0.11.0-m3.0` 在[语义任务与知识复用](docs/semantics.md)上接入[架构规则、变体、影响与签审恢复](docs/governance.md)。用 `npm run demo:m3` 运行库存案例。npm 包保留 `private: true`，没有内置模型。旧版消费者仍应核对自己的语言、策略和接口。

## 选择入口

| 来自 | 现在可以复用 | 需要分开保留 |
|---|---|---|
| [main 0.7.0](https://github.com/Hubujiu/Invaria/tree/2c430d88ac551133351e3e3a5d8aab63e73bf16a) | 模块、资源、禁止导入、所有者概念，三值判定，按版本查证 | `.invaria/state.sqlite`、旧插件、裁决、网页、全套语言适配与审批条件。M3 的 `pr`、`watch`、路由、影响分析和 SARIF 使用新合同 |
| [Core 0.8.0](https://github.com/Hubujiu/Invaria/tree/5ff41c9cdf404496374365d967ac8697caadfcfd) | 七个取证工具和窄范围 MCP，`verify` 仍只校验引文 | 需要原快照时显式传 `--src src` 和相同筛选。未指定范围的 CLI 现在使用全仓索引 |
| [Phase 1](https://github.com/Hubujiu/Invaria/tree/3d754750f26f0798d4bfdc6adda40a7e6d7443c2) | 结构检索、符号位置、锚点、解析复用和增量对照 | `src/index/cli.mjs` 是隔离的历史接口。使用新空目录，保留原缓存。历史成本复现需使用原提交 |
| [M1](https://github.com/Hubujiu/Invaria/tree/8e378fcad30a7559c64fb62efd989dceb4bd8395) | 全仓清单、两类规则、已有 schema 1 直接写请求、精确导航与路径导出 | M2 用新的 `invaria/m2/` 状态目录。保留 M1 工具和原库，重新建库与复核。启用 `questions` 或 `review` 时直接写也需要 `maintainer` 身份 |
| [M2.1](https://github.com/Hubujiu/Invaria/tree/917840db6c6297643e2dd4dbd1f814a28f655ed6) | 任务、七项业务摘要、独立审批与证据、失效历史 | 仍用 `invaria/m2/` 默认目录。仅允许精确匹配的 M2.1 解析格式升级，升级后 M2 不能再打开该副本 |

**先保护旧库。** 停止旧进程和写入。在当前用户独占、仓库外的新目录用 SQLite 在线备份 API 复制旧库，保留旧策略文件及原路径。不要热拷贝单个 SQLite 文件。下例假设两条路径已由操作者提供。

```bash
umask 077
trial=$(mktemp -d)
python3 - "$M2_STATE" "$trial" <<'PY'
import sqlite3, sys
from contextlib import closing
from pathlib import Path
db = Path(sys.argv[1], "index.sqlite").resolve().as_uri() + "?mode=ro"
with closing(sqlite3.connect(db, uri=True)) as src, closing(sqlite3.connect(Path(sys.argv[2], "index.sqlite"))) as dst:
    src.backup(dst)
PY
node src/cli.mjs sync --root "$REPO" --state "$trial"
node src/cli.mjs knowledge --root "$REPO" --state "$trial"
```

提交模式同步还须传入原 `--ref COMMIT`。第一次同步或 `check` 会发布新代，先确认 `stale`、知识记录与视图变化，再继续使用。解析格式不同将拒绝读取。索引绑定原根路径，跨目录重建请使用升级后生成的签审包和独立固定的摘要。

按需从含有相应提交对象的工具仓库建立独立检出。例如保留原生产工具时可用以下命令。

```bash
git worktree add --detach ../Invaria-0.7 2c430d88ac551133351e3e3a5d8aab63e73bf16a
```

旧版锁文件、测试、插件协议与验收材料留在原提交。`compiler/cli.mjs` 只转发到新 CLI。请使用版本独立的可执行路径。

## 试点接入顺序

1. 固定工具版本、工作树或提交、外部策略和私有状态目录。`npm ci --ignore-scripts` 安装锁定的解析器。目标仓库始终只作为数据。
2. 在独立副本核对 `coverage` 的文件分母、语言、模块归属、未解析关系和未分析的语义。先运行 [库存案例](docs/usage.md#完整演示)，再把经审核的目标策略交给 `sync --policy`。
3. 检查每条规则的 `staticTruth`、`truth`、见证和缺口。只有 `check` 或 `pr` 的退出 0 表示通过。未知必须保留复核状态。CI 验证固定提交并使用可信工具及策略。尚未迁移的规则由原门禁继续负责。
4. 先复用当前事实，检查证据和适用性。需要补证时，分析者与独立审核者分别签署。同一视图下核对图和 Markdown，变更后核对失效原因与重新入队。源文件、快照、事件、角色和策略需按同一保密等级保存。
5. 若试点结果与原有门禁冲突，保留双方的版本、规则分母和证据。不要清空状态以消除未决，不要用 `verify` 的成功代替放行。试点停止时可直接沿用原工具，保留新库供复核。

## 维护入口

- [命令合同](src/commands.mjs)、[CLI](src/cli.mjs) 和 [工作区](src/workspace.mjs) 定义参数、退出码与版本访问模式。[Core 工具](src/tools.mjs) 继续服务 [只读 MCP](integrations/mcp/server.mjs)。
- [全仓清点](src/index/inventory.mjs)、[解析和坐标](src/index/parse.mjs)、[依赖解析](src/index/resolve.mjs)、[SQLite 事务](src/index/store.mjs) 维护结构。语言前端只做语法提取。
- [可信输入](src/policy.mjs)、[任务与调度](src/tasks.mjs)、[证据与摘要边界](src/obligations.mjs)、[事实](src/facts.mjs)、[审批](src/ops/claims.mjs)、[规则](src/ops/rules.mjs)、[投影](src/ops/graph.mjs) 共享同一视图。自检示例在 [invaria.json](invaria.json)，必须从受信副本显式指定。
- [M0](eval/m1/README.md) 固定输入和阈值，[M1](eval/run/README.md) 采集和复算原有结果。[M2](eval/m2/README.md) 封存定点问题、跨会话证据和连续变更，见[测评结论](docs/evaluation/m2.md)。[M3](eval/m3/README.md) 对照真实治理历史与独立报告读者，见[实测和缺口](docs/evaluation/m3.md)。`npm run verify:all`、`npm run test:coverage` 是本仓本地验证，不能替代跨仓、Agent 或生产验收。

[仓库工作流](.github/workflows/invaria.yml) 使用基线提交检查拟合并树、范围和误提交的本地状态。基线具备 M3 时，使用基线工具与策略执行 `pr`，旧基线仅提示缺失，需保留旧门禁。另一个无持久化 Git 凭据的 runner 测试候选 CLI 和冻结评分器控制项。涉及工具、评测或策略等路径时仍要求 `invaria-policy` 环境审批与 `required` 检查。保护规则和审查人由仓库管理员配置，见[只读核对步骤](scripts/github/README.md)。本地测试无法确认远端保护配置。
