# Invaria 0.6.0 离线包

<!-- invaria:eval -->

Invaria 0.6.0 的 1368 项测评结果符合预期。正确拦截违规和要求复核也计入通过。

<!-- /invaria:eval -->

打开 `Invaria-16.html`，在顶部选择项目和状态。示例集包含 34 个 Git 项目、220 份地图和对应的 Agent 导航。使用支持 DecompressionStream 的现代浏览器。也可直接打开每个场景独立的 `reports/项目/场景/index.html`，无需启动服务。

- [库存契约](contracts.md)的正常预留 `reports/contracts/good/index.html`、重复扣减 `reports/contracts/retry/index.html` 和单独审批 `reports/contracts/test_edit/index.html`
- 两套原生构建的余额对照 `reports/variants/fast/index.html` 和跨构建复用回执 `reports/variants/replay/index.html`
- 宏内虚调用 `reports/focused-cpp/pr/index.html`、注入的查询对象 `reports/focused-knex/pr/index.html` 与反射调用 `reports/focused-reflect/pr/index.html`
- 按场景筛选[版本测评](eval.md) `reports/eval/index.html`
- 16 种语言仓库 `reports/warehouse/good/index.html` 和 13 处绕行的 PR `reports/warehouse/pr/index.html`
- C# 与 Python 共用原生库 `reports/hybrid/good/index.html` 和 绕行直写 `reports/hybrid/pr/index.html`
- Go 调用 Rust、C++ 和 C `reports/cgo/good/index.html` 和 只改规则 `reports/cgo/relaxed/index.html`
- Django 条件扣减 `reports/django/good/index.html` 和 共享 SQLite `reports/sqlite/good/index.html`

- [多套构建与宏](boundaries.md) `reports/native/pr/index.html`、反射候选 `reports/dispatch/unknown/index.html` 与跨框架写入 `reports/sqlalchemy/pr/index.html`。四语言账本的 [JDBC 绕写](boundaries.md#数据库框架实测)见 `reports/jdbc/pr/index.html`

## 不安装分析器就能使用

在解压后的 `Invaria` 目录使用 Node.js 24 和 npm。`SHA256SUMS` 校验包内文件，建议先通过独立渠道核对压缩包的 SHA-256。压缩包内已包含 npm 运行和测试依赖。解压后直接运行以下命令，避免 `npm ci` 先清空随包依赖再尝试下载。

```sh
sha256sum -c --quiet SHA256SUMS
node compiler/cli.mjs verify reports/hybrid/good
node compiler/cli.mjs find "同一订单重试" --model reports/contracts/good/model.json --limit 1
node compiler/cli.mjs route stock Reserve --model reports/hybrid/good/model.json --caller src/orders/terminal.cs
node compiler/cli.mjs route bulk ReserveBulk --model reports/warehouse/good/model.json --locations
npm run demo
npm run test:mcp
npm run test:mcp:tokens
```

若需将 CLI 安装在独立目录，请用同包内的 `invaria-0.6.0.tgz`，见[命令行安装说明](cli.md)。在此目录运行 `npm run test:consumer` 可独立演练[业务仓 CI](consumer.md)，另需 Git、Bash 和 Python 3。只读 MCP 的入口是 `integrations/mcp/server.mjs`。地图、模型和 PR 私有报告包含源码。

## 完整编译和复验

已验证 Linux x86-64、CPython 3.12、pip、dpkg-deb、Git、JDK 21、Go SDK、Chromium 和支持非特权用户命名空间的 Linux 内核。系统工具链不在包内。`INVARIA_GO`、`INVARIA_JAVA`、`INVARIA_PYTHON` 和 `CHROMIUM` 可指向本机可信程序。若系统的 `go` 指向同名程序，请显式设置 Go SDK 路径。

```sh
python3 -I compiler/setup.py --offline
npm run doctor
npm run demo:cgo
npm run demo:hybrid
npm run demo:sqlite
npm run demo:native
npm run demo:dispatch
npm run demo:orm
npm run demo:jdbc
npm run test:bundles
npm run test:workflow
npm run test:holdouts
npm run test:django
npm run test:orm
npm run test:rusqlite
npm run test:db:reports -- --live
npm run verify:all
npm run test:reports
```

`test:bundles` 会独立重算报告摘要，要求分析器、SDK 和 Node 版本与[记录](evidence/doctor.json)一致。`verify:all` 从受审样例重建结果。`test:jdbc` 的真实驱动测试需 `libsqlite3.so.0`、GCC、G++、C 开发头文件和 `unzip`。`test:rusqlite` 包含 `test:jdbc`，还需 rustc 和 Cargo 1.85.1。可通过 `INVARIA_RUSTC` 和 `INVARIA_CARGO` 指向已安装的工具链。正式分析 Rust 只需随工具分发的解析器和宏引擎。`test:runtime`、`test:runtime:boundaries` 和 `test:runtime:clients` 还需本机的 Rust、C/C++、Mono 等编译器与运行时。仅对可信样例执行运行测试，正式 PR 检查不加载候选项目为程序。正式编译、PR、导航和复验不需要大模型服务。对照 AEL 和 Codebase Memory 须另备官方二进制。

## 延伸阅读

[接入指南](README.md) · [生产部署与边界](production.md) · [验收记录](verification.md) · [能力与取舍](comparison.md) · [重新打包](release.md)

[Rust 宏引擎第三方声明](../../compiler/adapters/extra/mbe/THIRD-PARTY.txt)随包附带。SQLite 公共头文件取自锁定的 [go-sqlite3](https://github.com/mattn/go-sqlite3/tree/v1.14.55) 模块，保留[原始 SQLite 声明](https://www.sqlite.org/copyright.html)。用 `python3 -I compiler/test/native-sql-header.py` 可离线核对内容。JDBC 源码见 [Xerial SQLite JDBC](https://sources.debian.org/src/xerial-sqlite-jdbc/)。

第三方 npm 包保留自身许可证，Lucide 图标见 [LUCIDE-LICENSE](../../vendor/LUCIDE-LICENSE)。原始 wheel 与 .deb 归档保留各自许可和版权文件。可用 `dpkg-deb -x` 将 .deb 解入临时目录查阅 `usr/share/doc`。对应源码见 [glibc](https://sources.debian.org/src/glibc/)、[GCC](https://sources.debian.org/src/gcc-14/)、[LLVM](https://sources.debian.org/src/llvm-toolchain-18/) 和 [Linux](https://sources.debian.org/src/linux/)。[Rust 样本](../../compiler/test/upstream/sources.json)、[Saleor 样本](../../compiler/test/saleor/sources.json) 与 [上游归档清单](../../compiler/test/holdouts.py) 标明来源。
