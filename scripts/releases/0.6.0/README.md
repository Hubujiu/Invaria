# 0.6.0 的 CLI 安装后复验

这个脚本随 Git 历史保留。它只接受此版归档、配套源码、夹具和结果摘要，从空 HOME 和空 npm 缓存安装发行包。两份新建的 Git 仓库分别含 TypeScript 和 JavaScript 形参解构代码。所有分析、PR 门禁及报告验证都使用安装后的 CLI，执行时无需预先安装本仓库的依赖。

在配套源码仓根目录用 Linux 网络命名空间、Node.js 24、npm、Git 运行。将 `pkg` 指向[发行包](../../../docs/gate/cli.md)，先用受信来源的摘要确认包的身份。

```sh
set -eu
pkg=output/v060/invaria-0.6.0.tgz
testdir=scripts/releases/0.6.0
out=$(mktemp -d)
unshare -Ucn --pid --fork --mount-proc node "$testdir/release-ts-params.mjs" "$pkg" . --all > "$out/full.json"
unshare -Ucn --pid --fork --mount-proc node "$testdir/release-ts-params.mjs" "$pkg" . > "$out/focused.json"
node "$testdir/release-ts-params-summary.mjs" "$out/focused.json" "$out/full.json" . > "$out/summary.json"
cat "$out/summary.json"
```

全量检测每种语言的 30 个单独程序及一份组合源码，还会修复越权写入、在违规与合规版本上分别放宽规则。精简模式对两份组合源码、各四个单独样本和相同的三次变更重新生成报告。汇总检查两轮重合的 32 份报告清单是否一致。[汇总](../../../docs/gate/evidence/release-ts-params-summary.json)对应[全量](../../../docs/gate/evidence/release-ts-params.json)及[精简](../../../docs/gate/evidence/release-ts-params-focused.json)实测。原始记录包含工具版本，换环境可能改变原始记录的摘要。

- `matrix` 各列依次为 `check` 退出码、`pr` 退出码、新增数、保留数、修复数、是否需要独立审批。`verify` 必须保留每次门禁的退出码。错误的清单摘要必须返回 2。
- `relaxBlocked` 把订单划入库存模块。仅按候选规则检查得到 0，按基线比较 PR 仍返回 1 并保留原违规。`relaxClean` 在合规源码上做相同规则变更，PR 返回 3。
- `paramRest` 有两个访问器在同一行列触发不同的越界行为，需要保留两条诊断。
- `sealedBalance` 来自[单独编译执行的余额记录](../../../docs/gate/ts-dispatch.md)。CLI 只分析所给源码。由本地清单计算的摘要用来核对一致性，跨信任域验证需要独立的可信摘要。

另有[双进程 SQLite 事务实验](sqlite/README.md)，可选，需要可信的原生驱动。
