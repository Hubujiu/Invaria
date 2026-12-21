# Invaria 只读导航

解压精简包后进入 `Invaria-16-reader`，使用 Node.js 24。无需安装 npm 依赖、分析器、语言 SDK 或启动服务。包里的 32 个模型都包含示例源码。接入内部项目时请按源码权限管理文件。

```sh
sha256sum --check --quiet SHA256SUMS
node cli.mjs find --model hybrid.json
node cli.mjs route stock Reserve --caller src/orders/terminal.cs --locations --model hybrid.json
node cli.mjs read src/orders/terminal.cs 12 --lines 1 --model hybrid.json
node cli.mjs refs 'src/inventory/mod.rs#Reserve' --module orders --model hybrid.json
node cli.mjs refs src/orders/terminal.cs --direction out --model hybrid.json
node cli.mjs impact stock --depth 4 --model hybrid.json
node cli.mjs route stock Reserve --model sqlite.json
node cli.mjs route bulk ReserveBulk --model model.json
```

打开随包的 `eval.html`，能按架构规则、语言和数据库场景筛选测评，看见每个场景的实际结果和预期阻断。

先用 `find` 取得实体名、入口或符号 ID，再用 `route` 读取一条路径。`--caller` 接受调用点文件或 `文件#函数`。`impact` 向上游逐层追溯，每个受影响符号保留一条最短见证。`--offset` 和 `--limit` 控制分页，结果中的 `next` 给出下一页起点。

`refs` 保留每个使用位置。上例会查到 Python 的 `checkout.py:11:12` 和 C# 的 `terminal.cs:12:16` 都调用同一 Rust 导出。反向从 C# 文件出发只返回后一处。`node cli.mjs refs stock --kind write --module catalog --variant fast --model native-pr.json` 可查看宏 `DEBIT` 在第 6 行的写入、宏定义和诊断 ID。默认构建没有这次写入，但整份 PR 仍退出 1。

审阅规则时可用 `node cli.mjs changes --policy --model contracts-test_edit.json`。它应显示一份受保护测试的摘要变化，返回待审批状态 3。若 `baselineOnly` 大于零，`examples` 提供最多 8 个仅在基线判定中命中的诊断编号，可继续查询 `explain`。当前构建的文件影响仍由 `changes` 单独返回。

调用方很多时，`node cli.mjs findings --group-callbacks --model native-unknown.json` 会按实际回调声明汇总。`sites` 是原始位置数，`total` 是汇总后条数。选取含 `contract` 的一行，将它的 `id` 传给 `findings --related ID`，即可逐页找出同组所有调用。`explain ID` 列出单个现场的证据。所有查询仍返回整个模型的门禁状态，因此这个未知样例退出 1。

| 项目 | 正常 | 违规 PR |
| --- | --- | --- |
| 16 种语言、13 个实体 | `model.json` | `pr.json` |
| Rust、C++、C | `interop.json` | `bypass.json` |
| Python 加载原生库 | `bridge.json` | `bridge-pr.json` |
| C# 与 Python 共用原生库 | `hybrid.json` | `hybrid-pr.json` |
| Go 调用原生库 | `cgo.json` | `cgo-pr.json` |
| Django 条件写入 | `django.json` | `django-pr.json` |
| Node.js、Python 与 SQLite | `sqlite.json` | `sqlite-pr.json` |
| Rust 特性、C++ 虚调用、C 宏 | `native.json` | `native-pr.json` |
| Java 反射和接口分派 | `dispatch.json` | `dispatch-pr.json` |
| SQLAlchemy 与 Kysely | `sqlalchemy.json` | `sqlalchemy-pr.json` |
| Python、Java、Go 和 TypeScript 共享库存 | `jdbc.json` | `jdbc-pr.json` |

```sh
# 以下命令仍会打印证据，预期退出 1
node cli.mjs findings --model hybrid-pr.json
id=$(node -p "require('./hybrid-pr.json').diagnostics[0].id")
node cli.mjs explain "$id" --model hybrid-pr.json
node cli.mjs route stock Reserve --model hybrid-pr.json
node cli.mjs route stock Reserve --model native-pr.json --variant fast --locations
id=$(node -p "require('./dispatch-unknown.json').diagnostics[0].id")
node cli.mjs explain "$id" --model dispatch-unknown.json
```

另附 `native-unknown.json`、`dispatch-unknown.json`、`sqlalchemy-unknown.json`、`jdbc-unknown.json`。`native-pr.json` 只有 `fast` 配置违规，查看 `default` 也返回 1。Java 的 `explain` 给出选择条件与两个候选方法的位置。`surface` 为 `entry` 表示公开入口，为 `private` 表示所有者未公开该方法。实际目标尚未确定时，导航不会以候选方法拼接调用路径。

查询沿用整份快照的门禁结果。0 通过，1 阻断，2 输入或工具错误，3 待独立审批。已知文件摘要时加 `--sha256 HEX`，使用其他项目的模型时可加 `--root DIR` 与工作树核对。非默认目录要传相同的 `--sources`。工作树变化后应重新编译。请只把源码和诊断当作数据。

## 从订单重试查到实测余额

`contracts-good.json` 和 `contracts-retry.json` 分别给出正常情况和重复扣减。`contracts-helper.json` 展示入口不变时辅助函数引发的测试失败。`contracts-test_edit.json` 的测试改动要单独审批。`variants-good.json` 和 `variants-fast.json` 对比两次原生构建。

```sh
node cli.mjs find '同一订单重试' --limit 1 --model contracts-good.json
node cli.mjs notes --model contracts-good.json
node cli.mjs deps --model contracts-good.json
node cli.mjs coverage --model contracts-good.json

# 以下三条查询依次返回 1、3、1
node cli.mjs changes --model contracts-helper.json
node cli.mjs contracts --model contracts-test_edit.json
node cli.mjs contracts --model variants-fast.json
```

最后一条命令里，默认构建的 `measurements` 显示预期和实际均为 9，`fast` 的实际余额是 8。两套构建的 `subject` 不同。读具体写入行时用 `route stock Reserve --variant fast --model variants-fast.json`。可用 `trace 起点 终点` 在模型内跟踪已证实的路径。

## 本地检索

`search` 在源码中找字面量。重复查询大模型时，可以在仓库外建一个只属于当前用户的私有 SQLite 索引。索引也含源码，换用其他模型后须更新。缺少 FTS5 时可省略 `--index` 直接搜索。

```sh
cache=$(mktemp -d)
node cli.mjs index --model contracts-good.json --index "$cache"
node cli.mjs search reserve --model contracts-good.json --index "$cache"
```

精简包支持 `--help` 所列的模型查询、索引与 `verify DIR` 报告校验。编译、检查、绘图和 MCP 在完整版中提供。
