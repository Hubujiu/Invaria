# Invaria 只读导航

解压精简包后进入 `Invaria-16-reader`，使用 Node.js 24。无需安装 npm 依赖、分析器、语言 SDK 或启动服务。包里的 26 个模型都包含示例源码。接入内部项目时请按源码权限管理文件。

```sh
sha256sum --check --quiet SHA256SUMS
node cli.mjs find --model hybrid.json
node cli.mjs route stock Reserve --caller src/orders/terminal.cs --locations --model hybrid.json
node cli.mjs read src/orders/terminal.cs 12 --lines 1 --model hybrid.json
node cli.mjs impact stock --depth 4 --model hybrid.json
node cli.mjs route stock Reserve --model sqlite.json
node cli.mjs route bulk ReserveBulk --model model.json
```

先用 `find` 取得实体名、入口或符号 ID，再用 `route` 读取一条路径。`--caller` 接受调用点文件或 `文件#函数`。`impact` 向上游逐层追溯，每个受影响符号保留一条最短见证。`--offset` 和 `--limit` 控制分页，结果中的 `next` 给出下一页起点。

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

精简包面向已经编译好的模型，仅支持上述六个查询、帮助与版本。编译、检查、绘图、MCP 和报告校验在完整版中提供。
