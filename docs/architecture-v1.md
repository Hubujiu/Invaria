# 三层架构第一版

本版把一条操作从源码解析、查询、独立复核、显式采纳一路跟踪到失效和重新分析。六种语言共用这条证据链。版本名标记架构交付范围，npm 包仍为 `0.7.0`，插件、数据库和导出协议仍为 v3。

## 一次操作经过三层

以“从队列取出一项并返回”为例。如果返回值来自被删除的项，调用者同时依赖旧值和修改后的队列。若丢弃返回值，则这个返回值不再提供读的证据。队列可能由参数、字段或函数返回值提供。分析器必须能指出本次操作实际使用了哪个声明，以及这个判断在哪些条件下成立。

| 层次 | 责任 | 应当能核对的证据 |
| --- | --- | --- |
| L2 静态事实 | 语言插件识别声明、实参、操作数、求值和返回值。宿主按调用位置组合值流并校验输入 | [操作数约束](../compiler/core/access-contract.mjs)、[返回值来源](../compiler/core/result-inputs.mjs)、[值流](../compiler/core/value-flow.mjs)。原始事实保留源码位置。未知的实参不能借用其他调用者的路径 |
| L1 架构判定 | 将事实与所有者、允许入口、保护范围、有效裁决组合。逐项验证已知读写方向、目标、输入、授权和覆盖条件 | [关系校验](../compiler/core/relations.mjs)、[覆盖条件](../compiler/core/business.mjs)、[审批](../compiler/core/approval.mjs)、[重验](../compiler/core/overlay.mjs)。补充的关系携带裁决来源。审批不改写 L2 |
| L3 路径与业务解释 | 从同一代结果回答指定入口、声明和方向的问题，展示证据来源、可能路径、消费条件、未决点和假设 | CLI、MCP 和离线地图使用[同一套查询](../compiler/model/effects.mjs)。每项读写都能按声明和操作位置核对。门禁是否放行与路径是否已经证明分开显示 |

### 操作与证据

- JavaScript、TypeScript、Python、Go、Java 和 C# 的前端按各自语法识别可证明的操作。共享模型用 `receiver`、`source`、`destination` 区分接收对象、来源和目标。批量复制应分别解释来源读和目标写。
- `field`、`index`、`intrinsic`、`protocol` 表示判断的依据。存在类型或方法协议时也要核对实际提供者、参数形状、遮蔽和替换。协议可以提供候选，单凭协议无法排除其他行为。
- 消费返回值时，`previous` 表示取回原值，`membership` 表示使用是否存在的结果。每次使用分别计算依据摘要。静态边与部分建议分开，缺少实现或输入时保留未决点。
- 找到见证即可证明路径存在。证明不存在还要求相关搜索完整。只有同时指定声明和方向时，才检查单个未决操作数能否按方向、存储空间或不同字段排除。排除只对本次查询生效。使用 `--view frontiers` 仍能看到原始疑点和[具体理由](usage.md#按操作区分路径)。

### 动态部分如何进入与退出

1. 从已提交的静态快照提取上下文。两路分析独立作答，对方的意见和已有裁决不进入输入。可先用 `bindings context` 查看实际材料。
2. [业务绑定](business-bindings.md)检查目标、证据和覆盖。每个操作数及方向都要得到解释。回答相同仍可能有缺口。只读意见不能关闭同一操作的写入，附加一个无关调用也无法替代原操作。无写入意见、分歧和弃权继续待审。
3. 经 `bindings preview` 审阅后，只有满足现有权限和覆盖条件的完整裁决才能补入正式路径。部分裁决只提供候选。查询时对照 `truth`、`staticTruth` 和 `assumptions`。
4. 实现、配置、依赖或证据变化后，同步先重验旧裁决并撤回失效关系。授权并配置[模型提供方](ai-provider.md#依据变化后自动重新分析)后，可用 `sync --reanalyze` 或 `watch --reanalyze` 重分析变化的输入。模型失败不回滚失效，不恢复旧审批。离线同步不调用模型。

## 运行三语言示例

按照[环境说明](../HANDOFF.md#新环境复现)安装依赖后，在仓库根目录运行。不需要运行被分析程序。

执行 `npm run demo:architecture`。脚本复制[示例源码](../examples/operands/)到临时目录，使用两份预设回答，模拟一次人工单点裁决，再编辑源码并触发重分析。不会读取业务项目或调用模型。执行完可分别打开以下文件。

| 文件 | 如何判读 |
| --- | --- |
| [初始分析](../output/architecture-v1/evidence.html) | 查看 `next` 的候选读写和 `inspect` 的写方向排除。两路模拟意见只解释写入，覆盖不足，程序拒绝 AI 直接采纳 |
| [模拟人工核对后](../output/architecture-v1/reviewed.html) | 演示者在样例中明确补充读写。查 `next` 可见两条路径都带有人工来源。此时 `truth="true"`、`staticTruth="unknown"`，L2 与初始结果相同 |
| [依据改变后](../output/architecture-v1/changed.html) | `next` 改为丢弃返回值。旧裁决失效，两路重新分析，已确认路径为零，只剩候选写 |
| [查询数据](../output/architecture-v1/evidence.json) | 列出前六次查询、建议缺口、采纳后的路径、失效 ID 和重分析后的查询 |

也可以在另一个临时目录中逐项查询初始状态。

```sh
PROJECT=$(mktemp -d)
CLI=compiler/cli.mjs
cp -R examples/operands/src examples/operands/invaria.json "$PROJECT/"
node "$CLI" sync --root "$PROJECT" --init-from-repo
FIELD=src/counters/Counter.java#Counter.amount
node "$CLI" effects inspect --binding "$FIELD" --kind write --view frontiers --root "$PROJECT"
node "$CLI" effects increment --binding "$FIELD" --kind write --view possible --root "$PROJECT"
for entry in next discard retry
do
  node "$CLI" effects "$entry" --view possible --root "$PROJECT"
done
node "$CLI" effects Transfer --group-by operation --root "$PROJECT"
node "$CLI" render --root "$PROJECT" --out evidence.html
```

| 入口 | 预期结果 |
| --- | --- |
| `inspect` | 查询写入 `Counter.amount` 得到 `staticTruth="false"`。原始读疑点仍在，`exclusion.reason` 为 `direction` |
| `increment` | 同一字段存在旧值读和写。写入尚未确认，结果为 `unknown` |
| `next` 与 `discard` | 两者都有候选写。只有使用了取出值的 `next` 多一条对应的候选读 |
| `retry` | 经 `take` 转交后，读写只指向该次实参 `backlog` |
| `Transfer` | 复制有两条静态路径，读 `Inbox` 并写 `Outbox` |

示例有意保护 `ready`。两处动态调用仍未裁决，所以整体门禁为 `blocked`。打开生成的 `evidence.html` 可逐项检查。更改 `next` 让它丢弃返回值，再执行同步和查询，就能观察候选读如何变化。需要核对从双路建议、审批到过期重分析的完整过程，可执行 `npm run test:contract`，其中[生命周期测试](../compiler/test/access-contract.test.mjs)使用本地受控回答。

## 验证范围和正式环境待办

- [功能验收与预算](gate/README.md)对照三份历史版本。严格性能预算单列，保留原阈值。
- [六语言回归](generalization.md)分别统计静态确认、额外候选、遗漏、错误排除和无法定位的声明。独立留出组同时保留首次盲测和开封后的复测。样本覆盖率不能替代部署项目的核验。
- [原始业务样本](saleor-ai.md)用于核对多目标和依据变更。静态快照能识别逻辑存储，部署后端、所有者、授权和实际路由仍需可信输入。两路冻结回答只用于回放，本版未通过远程模型 API 做生产验证。

当前边界包括 L1 的部署权限和跨服务资源身份、L2 的动态别名、跨构造器转交及外部实现、L3 的跨任务顺序、事务提交和回滚。正式接入时先在只读快照上核对真实资源和授权，审阅未决点，再按已有权限逐项采纳。对无法证明的部分保留未知。
