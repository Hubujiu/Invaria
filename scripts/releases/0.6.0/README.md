# 0.6.0 发行复验

[整箱出库复验](cartons/README.md)另建一个 Python、Rust、C++、C 仓库，对比源码、离线安装和解压发行包的 CLI。检查实际余额、直接绕写、间接别名、修复与独立审批。这组验收单独计量。

## 实测终端寻址成本

从“预留批发商品”开始，阅读器先执行 `find`。取第一条匹配里的实体、入口，交给 `route`。用到的代码来自订单里的 Rust 调用、库存中心的 C++ 检查和 C 写入。下面两条命令在解压后的 `Invaria-16-reader/` 内运行，只需要 Node.js 24。

```sh
node cli.mjs find 预留批发商品 --limit 1 --model model.json
node cli.mjs route bulk src/inventory/api.cpp#ReserveBulk --model model.json
```

同一份模型内有 50 个源码文件。按 `gpt-tokenizer@3.4.0` 的 `o200k_base` 计算，路径与全部源码共 2,663 Token。三种读取方式的计量边界如下。

| 用法 | 计入的内容 | Token | 比全读少 |
| --- | --- | ---: | ---: |
| 已知入口 | 只取路由正文 | 148 | 94.4% |
| 查询接口 | 检索参数与结果 97，路由参数与正文 164 | 261 | 90.2% |
| 终端命令 | 检索命令 20，原样输出 141，路由命令 19，原样输出 148 | 328 | 87.7% |

[逐项实录](reader-tokens.json)覆盖这份模型的 13 个库存实体。用文档中的业务短语分别搜索，13 次都能用首个结果完成路由。每次读取 2 至 3 份源码片段，终端命令及输出共 283 至 334 Token，中位数 314。两轮输出逐字节相同。每条命令和每次标准输出单独计量，保留末尾换行，不含终端提示符、工具清单、模型推理与对话。业务短语均为已知示例，未评估任意自然语言命中率。

**一次要查多少条路径会影响选择。** 顺次独立查询这 13 个入口共需 4,065 Token。如果一次任务需要通读所有入口，直接读这一小仓的完整源码可能更省。需要逐项核对规范和定位越界时，路由还附有所有者和写入限制。

### 重放命令和计量

从受信工具仓根目录执行。需 Node.js 24.22.3、解压工具和两个已校验的 ZIP。阅读器无需安装依赖，计量器使用完整版附带的分词器。若已在工具仓安装开发依赖，也可把最后一个参数换成 `.`。测评的接口与 MCP 口径见[导航测评](../../../compiler/eval/navigation.mjs)。

```sh
set -eu
work=$(mktemp -d)
unzip -q output/v060/Invaria-16-reader.zip -d "$work"
unzip -q output/v060/Invaria-16.zip -d "$work"
(cd "$work/Invaria-16-reader" && sha256sum --quiet -c SHA256SUMS)
(cd "$work/Invaria" && sha256sum --quiet -c SHA256SUMS)
dir=scripts/releases/0.6.0
unshare -Ucn --pid --fork --mount-proc node "$dir/reader-tokens.mjs" \
  "$work/Invaria-16-reader" "$work/Invaria" > "$work/actual.json"
cmp "$work/actual.json" "$dir/reader-tokens.json"
```

## 从 Git 基线和补丁重建

需要[离线构建工具链](../../../docs/gate/release.md)、包含基线 `ca3042b` 的受信完整 Git 历史、验收包和完整版。先从可信来源核对两个包的摘要，再按验收记录检出受验提交。**脚本以当前 HEAD 的树为准。** 只在经过审阅的工具仓执行。不要用来运行未审的 PR 代码。

在工具仓根目录中，将两个路径换成解压后的验收目录和完整 ZIP。若两者已在同一目录且使用原文件名，可省略第二个参数。

```sh
unshare -Ucn --pid --fork --mount-proc bash scripts/releases/0.6.0/from-git.sh \
  /path/to/Invaria-0.6.0-validation /path/to/Invaria-16.zip
```

[脚本](from-git.sh)在临时目录检出基线并应用补丁，逐项检查干净目录，确认 Git 树与本地受审提交相同。它只从完整 ZIP 提取 `vendor/` 的固定依赖归档，从空缓存安装三套 Node 依赖和分析器。随后重跑主验收、MCP 计量、报告核验和离线页，复验八份下载，再核对重新打包的四份 SHA-256 和 13 组阅读器输出。Node.js 版本和分词器版本也在计量记录里，精确复验请对齐工具链。

## 从独立 CLI 包安装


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

## 文档加载与操作超时

在已安装依赖的可信 Git 源码仓完成 `npm run verify:all` 后，从仓库根目录运行以下命令。需要 Linux 用户和网络命名空间、Chromium 以及 Playwright。若只重建本实验的输入，可按[测评说明](../../../docs/gate/eval.md)运行 `npm run eval:check`。

```sh
unshare -Ucn --pid --fork --mount-proc node scripts/releases/0.6.0/navigation-budget.mjs
```

[实验](navigation-budget.mjs)核对已归档评测结果与页面摘要，读取两份浏览器测试的超时配置。用内存路由模拟慢加载，检查旧设置实测报错，新设置下首页和带片段刷新保留完整响应、库存余额和筛选数量。另用延迟的样式表测试 `setContent`，用不存在的按钮测试操作上限。测试期间仅有回环接口。[本次记录](../../../docs/gate/evidence/navigation-budget.json)中的耗时取决于主机负载，不参与评测结果摘要。
