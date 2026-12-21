
# 离线构建与发行复验

本页给维护者使用。已有离线包时可以直接按照[使用说明](offline.md)打开地图、查询模型或运行检查。打包和运行示例需要可信的工具源代码与测试数据。严禁把候选分支作为打包工具或依赖清单。

## 准备依赖

在容器里反复跑浏览器或 `test:references` 时，建议启用容器的 `--init`，由初始化进程回收浏览器和外部图谱工具退出后的子进程。允许用户命名空间的 Linux 主机也可以用 `unshare -Ucn --pid --fork --mount-proc npm run verify:all` 同时隔离网络和进程。临时 Git 仓库已关闭自动维护，不会修改用户的全局配置。

发行目标为 Linux x86-64、Node.js 24、npm 11 和 CPython 3.12。分析其他语言还要准备[运行手册](interop.md)列出的系统工具。严格复现须对齐[实测工具链](evidence/doctor.json)，在相同机器架构、工具版本、锁文件与验收记录下比较。安装阶段允许从官方软件源下载。分析、比较、查询和打包阶段可断网。

```sh
npm ci --ignore-scripts --no-audit
npm ci --prefix integrations/mcp --ignore-scripts --no-audit
npm ci --prefix compiler/test/drizzle --ignore-scripts --no-audit
python3 -I compiler/assets.py --fetch
python3 -I compiler/setup.py --offline --assets .invaria/assets
node compiler/cli.mjs doctor
```

`assets.py` 默认写到 `.invaria/assets`，可用 `--out DIR` 更改目录。每组缺失的依赖先下载到临时目录，全部匹配清单后才发布。已有的组逐个校验，不自动覆盖异常包。更新锁文件后在空目录准备新依赖。省略 `--fetch` 时禁止下载，可以从本机已预热的 npm 缓存补齐缺失的 npm 归档。使用随包资产时执行 `python3 -I compiler/assets.py --out vendor`。

| 清单 | 随包资产 |
| --- | --- |
| [分析器](../../compiler/adapters/analysis.lock) | 12 个轮子包，每个项目和版本恰好一份，逐包核对 SHA-256 |
| [Django](../../compiler/test/django.lock) | 3 个轮子包，仅供可信运行测试 |
| [SQLAlchemy 与 aiosqlite](../../compiler/test/sqlalchemy.lock) | 4 个轮子包，仅供可信数据库运行测试 |
| [Xerial SQLite JDBC](../../compiler/test/jdbc.lock) | 2 个 Debian 包，测试时提取 JAR 和 JNI，无需系统安装 |
| [go-sqlite3](../../compiler/test/gosql.lock) | 1 个锁定的 Go 模块源码包，用来核验 C API 头文件并为可信的 Go、C 和 C++ 用例构建 SQLite |
| [rusqlite](../../compiler/test/rusqlite/Cargo.lock) | 14 个源码包逐一按 Cargo.lock 核对 SHA-256。仅供可信测试在空 Cargo 缓存中使用 SQLite 3.53.2 |
| [Linux 头文件](../../compiler/adapters/headers.lock) | 4 个 Debian 包，仅提取文件，不运行安装脚本 |
| [上游样本](../../compiler/test/holdouts.lock) | 3 个固定版本的上游源码归档，不执行上游构建 |
| [项目锁](../../package-lock.json)、[MCP 锁](../../integrations/mcp/package-lock.json)和 [Drizzle 锁](../../compiler/test/drizzle/package-lock.json) | 4 个生产包与 120 个构建、验证和 MCP 归档，按 SHA-512 去重，禁止安装钩子 |

Rust 声明宏的 WASM 引擎随工具提供。[固定工具链、源码及重建步骤](boundaries.md#复现工具与运行测试)独立于上面的 167 个归档。`test:install -- --full` 会分别损坏临时安装中的模块和 SQLite 头文件，确认 `doctor` 以工具错误拒绝。

## 核验数据库证据

运行 `npm run test:runtime:boundaries` 前先准备[完整语言工具链](#从发行包重放所有语言)。它会执行 92 个多语言程序，还会运行 `test:lifetimes`、`test:ownership`、`test:python:dispatch`、`test:csharp` 和 `test:ts:dispatch`。单独重放 C# 需要 Mono 的 `mcs` 和 `mono`。门禁和 C# 静态评测无需 Mono。

`test:orm` 中的 SQLTagStore 实验需要提供 `DatabaseSync.createTagStore` 的 Node.js 版本。验证机和 CI 使用 24.22.3。CLI 做静态检查时不启动 SQLite。

`npm run test:db:reports` 逐行核对[各组数据库记录](evidence/database-reports.json)与当前用例，检查编号、实际 SQL 或操作、余额、静态分类、门禁结论与定位，再从原始行重新计数。完整打包和 `test:reports` 会自动核对归档。这个核验不启动数据库。使用与记录相同的运行环境，可以重新生成数据并逐字节比较。

```sh
unshare -Ucn npm run test:orm
unshare -Ucn npm run test:rusqlite
unshare -Ucn npm run test:db:reports -- --live
```

只有修改受信用例或工具并审阅了实际行为后，才由维护者执行 `npm run test:db:reports -- --record` 来替换各组报告与摘要。该命令仍逐条核对预期操作和结果。额外 15 个 Drizzle 实验的记录在 [独立归档](../../compiler/eval/drizzle-audit-runtime.json)，`--live` 和 `--record` 都会与 `output/boundary/drizzle-audit.json` 逐字节比对。在临时解压目录中，`distribution.sh --full` 还会保持计数不变，单独篡改一条余额并确认审核拒绝。

## 从源码生成发行物

[补充 PR](boundaries.md#重放三笔补充-pr)由 `npm run test:focused` 生成。完整离线验收会重放并比对 `docs/gate/evidence/focused-replay.json` 和 `focused-reflect-runtime.json`。维护者更新了用例或渲染器时，先审核输出，再同步 `output/focused/replay.json`、`browser.json`、`reflect-runtime.json`、截图和测试仓库。

在可信工作区运行。`verify:all` 会重建示例数据。在维护分支变更了工具时，先审阅结果，运行 `unshare -Ucn npm run test:mcp:tokens` 重新计量当前模型，再由维护者执行 `python3 -I compiler/test/reports.py --record` 更新 Git 包、模型摘要、计量与截图。维护者还需更新对应运行日志与[验收说明](verification.md)。重打同一份制品无需改动历史证据。审计和打包都会拒绝模型摘要不一致的计量记录。

```sh
unshare -Ucn npm run verify:all
unshare -Ucn npm run eval:audit
unshare -Ucn npm run test:reports -- --reviewed
unshare -Ucn python3 -I compiler/release.py --assets .invaria/assets
(cd output && sha256sum -c Invaria-16.sha256)
unshare -Ucn bash compiler/test/distribution.sh output --full
```

`npm run pack:cli` 与完整打包都会先执行测评同步校验。实现、工具版本或受审证据发生变化时必须先审阅和重测。完整版还会从测评结果重建摘要和交互页，并核对浏览器验证过的页面摘要。解压后的工具源目录必须具有相同的测评输入指纹。`test:reports -- --reviewed` 逐个比对归档和验收清单，不更新基线。

`release.py` 使用空 npm 缓存，仅从已核对的本地归档安装。它会拒绝不匹配的模型、报告、地图或浏览器校验结果。仅构建 CLI 时，在工具仓根目录运行 `npm run pack:cli`，再用 `npm run test:install` 安装复验。安装包位于 `output/invaria-0.6.0.tgz`。执行 `(cd output && sha256sum -c invaria-0.6.0.tgz.sha256)` 核对摘要，再按[独立安装说明](cli.md)操作。CLI 单独构建在缺少本地归档时可沿用已填充的 npm 缓存。`INVARIA_ASSETS` 可让安装测试在干净目录中附加原生和 SQLite 检查。

### 从发行包重放所有语言

只在可信的发行副本执行下列验收。`--full-runtime` 包含 `--full` 的检查，另运行 `test:runtime`、`test:runtime:boundaries` 和 `test:runtime:clients`。它会从发行包里的固定源码重新编译，逐个比对 92 个程序的运行结果与诊断位置，以及 16 个不同语言客户端发出的参数和独立 SQLite 重放。精简包与静态门禁无需这些运行环境。

```sh
unshare -Ucn bash compiler/test/distribution.sh output --full-runtime
```

在 `--full` 的依赖之外，另备 `php`、`ruby`、`kotlinc`、`kotlin`、`scalac`、`scala`、`swiftc`、`lua` 和 `dart`。脚本在解包前列出缺失命令并以 2 退出。只运行 `test:runtime:boundaries` 也要准备这些语言的命令、JDK、Go 和上文列出的原生工具。

有全套分析工具和依赖归档时，运行 `unshare -Ucn npm run test:install -- --full`。它从空 npm 缓存安装实际发布包，用安装目录里的 `invaria doctor` 执行全部探测，克隆十六语仓库的 Git 包后，核对绕写与修复的退出码、标准输出及每份报告的 SHA-256。依赖 `docs/gate/evidence/` 的已审摘要与该版本一致。

## Git 样例的复现

Git 在并行选择增量压缩对象时，可能给相同提交和标签生成字节不同的 `.bundle` 文件。[Git 2.56.1 对照](evidence/bundle-repeat.json)中，同一个库存重试样例用默认参数打包 20 次产生两种摘要。测试夹具现在只在新建的临时仓库内设置 `pack.threads=1`。固定后 20 次摘要相同。34 个归档分别还原对象并重打包 3 次，每个项目的 3 份结果完全相同。仅 `contracts.bundle` 对应的归档摘要有变动。原仓库配置保持不变。

运行 `node --test compiler/test/bundle-stability.test.mjs` 可独立创建两个带有写入、修复历史的仓库，比较归档字节。可复现范围限定在相同平台、Git 和依赖版本。若升级工具链导致归档改变，应先复核对象、引用和报告，再由维护者更新记录。

## 接收方复验

默认复验也会解包、克隆随附的 Git 样例、离线安装 CLI 并实际打开地图。先在 Linux 上准备 Bash、Node.js 24.22.3、npm 11、CPython 3.12、Git、`sha256sum`、`unzip`、`cmp` 和 Chromium。浏览器默认使用 `/usr/bin/chromium`，可用 `CHROMIUM` 指定其他路径。只查看已生成的地图或用精简阅读器查询时，按[离线使用说明](offline.md)准备即可。

从可信的工具副本运行 `bash compiler/test/distribution.sh 发行目录`。先经独立渠道确认清单摘要或签名，再使用脚本。脚本会核对发行清单，解压两个 ZIP 到临时目录，核对包内 `SHA256SUMS`，清空 HOME 和缓存，禁用网络依赖。它使用禁用工具搜索路径的 Node 运行精简包，核对十一个项目的正常路由与违规 PR，以及四份未知模型的解释，还验证 6 份契约模型、索引与审批状态。精简包共 32 份模型。随后核验本地 MCP、安装包与 HTML。还会复测两种 MCP 模式的实际输入输出长度，逐字节核对计量记录。用 `unshare -Ucn` 或同等隔离机制从操作系统层断网。

`--full` 另外需要[语言分析器的系统依赖](interop.md#运行与复验)、系统的 `libsqlite3.so.0`、GCC、G++、C 开发头文件、Rust 标准库、rustc 和 Cargo 1.85.1、`nm` 以及 Mono 的 `mcs` 和 `mono`。脚本会在解压前检查 `cc`、`c++`、`nm`、`rustc`、`cargo`、`mcs`、`mono` 是否可用。仅静态检查无需 Mono。`--full` 额外在解压的目录中完成离线分析器安装、依赖核验、上游扫描与回调分组重放、合并演练、Git 复验、浏览器渲染、10,000 个文件的容量测试、报告审计和二次发行。脚本最后比较独立 HTML、CLI、完整 ZIP 和精简 ZIP 的四个 SHA-256。两份 ZIP 中的 `SHA256SUMS` 与同包内的摘要用于发现损坏，不能证明来源可信。

`npm run test:reports` 从本次生成的 Git 归档读取原始对象，与模型逐份对照。仅有完整离线包时，可在解压目录运行 `python3 -I compiler/test/git_history.py`，直接核对随包交付的 `reports/` 与受审的 `.bundle`。需要 Git 和 Python。该核验不执行被检项目，也不启动 Invaria 的源码分析器。它检查受信侧规则与测试、候选侧源码、逐行差异、事实坐标和每套构建对应的验证输入。签名有效性另由编译器核验。完成 `npm run verify:all` 后运行 `python3 -I compiler/test/git-history-test.py` 可在临时目录重放 8 个错误模型。

审计时用当前代码重新计算 220 个场景的地图、摘要、SARIF 和判定，并重建合集进行逐字节核对。负向测试会在临时副本末尾多写一个换行，确认旧合集会被拒绝。发行时另外比对 55 份导航文本和 7 份新增查询结果与相应 CLI 实测输出的摘要，用完整快照复核十六语仓库的 52 个文件。记录工具按清单选择截图与样例，避免把其他输出混进发行物。

新版本升级时保留基线配置与旧版报告，在同一份受信任历史上重放新旧版本，分别审阅新增阻断、未知转通过、定位变化和工具门禁变更，再切换 CI 固定版本。异常时恢复旧工具、锁文件和对应分析器，重新计算当前提交。避免将旧模型当作新提交的审批凭据。
