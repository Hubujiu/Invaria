# 验收、性能测量和归档复核

[验收看板](evidence/eval-v3.html) · [逐例 JSON](evidence/eval-v3.json) · [性能原始数据](evidence/benchmark.json) · [用例清单](../../compiler/eval/manifest.json)

本目录保存本地运行证据，**尚待独立人工审阅**。用例通过只说明给定输入和断言成立。它不能证明所有目标仓库都不存在误报或漏报。时间、加速比和 token 是对本次实现的观测。它们单独显示，不参与默认正确性判定。

## 本次观测

在 Linux x64、Node.js 24.22.3、Python 3.12.14、Chromium 156 的环境里运行。验收和基准绑定同一份输入，指纹以 `7b52d2e8aab3` 开头。

| 编辑场景 | 重解析文件 | 重链接键 | 增量耗时 | 同一次编辑全量耗时 |
| --- | ---: | ---: | ---: | ---: |
| 50 文件，修改 TypeScript 函数体 | 1 | 1 | 16.1 ms | 956.7 ms |
| 50 文件，修改跨语言 ABI | 5 | 1 | 102.2 ms | 1,115.8 ms |
| 1,250 文件，修改 TypeScript 函数体 | 1 | 0 | 152.1 ms | 1,228.7 ms |
| 1,250 文件，修改一个导出签名 | 11 | 1 | 114.3 ms | 1,272.5 ms |
| 10,000 文件、64 MiB，修改一个函数体 | 1 | 0 | 1,431.4 ms | 2,607.5 ms |

每行的增量与全量事实摘要均一致。1,250 文件的函数体编辑加速比为 8.1 倍，参考值为 15 倍。50 文件的 ABI 改动涉及共用符号表的 5 个 C 与 C++ 文件。容量样例冷启动 4,155.4 ms。未做改动的 1,250 文件项目没有重新解析或链接，整轮同步耗时 115.2 ms，包含快照、缓存读取、判定与提交。

本次归档包含 14 个套件、142 个通过的用例。其中 2 个用例的观测超出参考值。`npm test` 还运行 20 项 GitHub 检查、3 项工作流演练和 1 项离线看板测试，共 166 项。

| 导航任务 | 实际 token | 参考值 | 结果 |
| --- | ---: | ---: | --- |
| market 查找并路由 | 365 / 1,452 | 全读的 25% | 25.14%，超出参考值 |
| mixed 查找并路由 | 344 / 611 | 全读的 42% | 56.30%，超出参考值 |
| warehouse 查找并路由 | 360 / 2,663 | 全读的 10% | 13.52%，超出参考值 |
| 50 文件项目，检查一条疑点 | 466 | 450 | 超出 16 |
| 164 文件项目，检查一条疑点 | 501 | 450 | 超出 51 |
| 上述两项裁决往返 | 128 和 125 | 250 | 均在参考值内 |
| 20,001 条引用，首条和指定位置 | 87 和 89 | 120 和 95 | 均在参考值内 |

路由保留首个外部调用点和调用点总数。疑点检查保留源码、候选、边界、来源和摘要。引用用例逐项检查 667 页并验证 12 次跳页，连续扫描耗时约 243 ms。12 MiB、1,000,017 行的检索通过 96 MiB 老生代限制。监听写入后，原 MCP 进程在 345.9 ms 内读到了新世代。编译器自检结果为 `review`，没有阻断项。注入 3 处架构违规后均被检出。

## 如何复现

从仓库根目录操作。环境准备和浏览器路径见 [README](../../README.md)。不要把真实项目的策略、裁决或访问凭据写入测试夹具。

```sh
npm ci --ignore-scripts
npm run setup:analysis
npm test
npm run eval:sync
npm run eval
npm run eval:diff
npm run eval:audit
npm run eval:check
npm run benchmark
```

| 命令 | 读取和写入 |
| --- | --- |
| `npm test` | Node 测试，包括离线地图、归档看板、CLI 和 MCP 子进程。测试项目在临时目录创建 |
| `npm run eval:sync` | 校验实际命令、原子操作、内置插件、规则名和用例清单，输出当前指纹。不会改写预期值 |
| `npm run eval` | 在 `output/` 生成候选 `eval-v3.json` 与 `eval-v3.html`，失败也保留具体用例 |
| `npm run eval:diff` | 默认比较本目录的归档与候选。`-- --base 旧.json --candidate 新.json` 也可传完整 Git 提交 ID。读取提交时会核对原始字节、清单和归档指纹，不执行该版本的代码 |
| `npm run eval:audit` | 复核代码边界、清单、归档输入指纹以及看板是否能从 JSON 原样生成 |
| `npm run eval:check` | 重新执行并核对归档。输入指纹变动但证据尚未更新时也会失败 |
| `npm run benchmark` | 在临时项目测量冷启动、无改动、编辑、签名或 ABI 变化和容量边界。默认写 `output/benchmark.json`，可加 `-- --skip-capacity` |
| `npm run test:map`、`npm run test:map:eval` | 分别单测架构地图和验收看板 |

`npm run eval -- --phase 3` 执行第 0 到第 3 阶段。`--phase` 可选 0 到 5，部分运行的候选文件名带阶段号。`npm run eval:diff -- --phase 3` 对照相同的阶段范围。`npm run eval:diff -- --enforce-budgets` 额外把导航、分诊、翻页和热更新超出参考值视为失败。单独基准脚本记录的墙钟时间不在这个开关内。

## 目标如何落到测试

| 阶段 | 套件 | 可核对的结果 |
| --- | --- | --- |
| 0 | `clean-boundary` | 原型清理、公开 Schema、含写文件和建库语句的输入没有执行 |
| 1 | `atomic-kernel` | 契约负例、读写隔离、事务回滚、符号链接路径保护、两端描述一致 |
| 2 | `plugin-ecosystem`、`static-precision`、`bindings`、`uncertainty-fidelity` | 外部 ESM 与 stdio 组合、插件降级、静态路径与反例、12 类疑点、语法错误和源码坐标 |
| 3 | `polyglot`、`release-history`、`l2-incremental` | 多语言和外部接口，对照函数体、签名、文件增删改名、ABI、DDL、变体、插件开关、连续编辑与包名冲突 |
| 4 | `resolution-loop` | 策略、来源、过期、转人工、私有入口、未授权写入、回调分级、编译器自检及违反规则的负例 |
| 5 | `l3-auto-derive`、`navigation-budget`、`watch-mcp-live`、`integrity` | 入口和拓扑、版本变化、离线交互、长文件检索、大量引用、跨进程世代更新、变异检测 |

用例排序和输入见[清单](../../compiler/eval/manifest.json)，执行逻辑见[套件目录](../../compiler/eval/suites/)。原单语和多语言样例之外，还使用[文档发布](../../examples/review/)和临时生成的不同规模项目。浏览器测试在禁用网络的独立 Chromium 页面载入完整导出 HTML，检查页面错误、请求、状态过滤、源码定位和窄屏布局。它不测试操作系统的默认打开程序或浏览器对 `file://` 的管理策略。

## 在 0.6.0 历史上回放

[历史套件](../../compiler/eval/suites/release-history.mjs)在临时 Git 仓库中逐个读取 33 份静态历史、204 个标签对应的版本。用 `good` 或 `clean` 的声明执行 `pr`，按标签校验代码判定、配置变化、违规位置和关键不确定性。原始 bundle 保持字节不变。旧地图、安装脚本和目标程序均不参与分析。另有 [Rust/C 和 Saleor 源码切片](../../compiler/test/upstream.mjs)，读取前核验来源清单中的 SHA-256 和 Git 对象 ID。

四份历史在原始正常版本中也有无法静态证明的受保护行为。`dispatch` 和 `jdbc` 使用 Java 反射，`focused-cpp` 使用间接虚调用，`ownership-callback` 传递函数地址。它们在默认策略下阻断，测试会核对这个结果。`focused-knex` 和 `focused-reflect` 中通过未绑定查询客户端修改受保护表的版本也会阻断，证据保留为待复核的潜在写入。

[本仓工作流](../../.github/workflows/invaria.yml)直接对照 26 个正常项目。剩余的 `examples/boundaries/dispatch` 和 `examples/boundaries/jdbc` 由带有阻断断言的套件覆盖。候选评估仅以 Git 对象读取，工作流执行的是可信基准的代码。候选归档与清单必须一致，但指纹不能替代在受信环境中运行候选版本。首次从旧版升级时需独立审核 v3 基线，旧版 v2 与 v3 的归档格式不同。

## 测量口径

- 增量与重新执行 `sync --full` 使用同一份修改后的源码。案例比较规范化摘要和序列化字段顺序，独立基准脚本比较 L2 的 `factsSha`。加速比按同一次编辑的全量时间除以增量时间。首次运行和已加载分析器的运行成本可能不同。
- `warehouse` 是 50 个多语言文件的合成项目。大项目另有 1,200 个 TypeScript 文件，其中 10 个调用方直接依赖被修改的声明。容量测试用每文件一个简单函数和填充注释构成 10,000 文件、64 MiB，测量的是输入容量，不能外推到同体积的密集语法树。超出文件数和字节数时均需拒绝，并保留上一代。
- 使用 `gpt-tokenizer` 的 `o200k_base` 计量。全读串包含文件名和原文。路由计入 `find` 与 `route` 的请求参数和返回对象。分诊计入筛选请求、单条队列返回、检查请求与完整检查结果。裁决计入请求与返回。引用页按单条返回对象计。以上均不含 MCP 的 JSON-RPC 外层、系统提示、模型输出或人工阅读时间。
- 大量引用的连续翻页复用同一进程内的已提交投影和索引。首读、切换查询条件或切换世代需要建立索引。受限内存检索单独启动 `--max-old-space-size=96` 子进程，限制 V8 老生代，进程总内存可能更大。
- 热更新从写入文件开始，经过监听去抖和 SQLite 提交，到已运行的 MCP 进程读到新世代为止。时间均为本机一次运行的样本，受硬件和并发负载影响。

## 提交前复核

1. 保留上一份已审阅的 JSON，先生成候选，再对比逐例增删和结果变化。新增覆盖无法抵消其他用例失败。若只是改了输入也要查看 `inputsChanged`。
2. 分开核查静态确定边、错误、未确认目标和裁决来源。对摘要变化重跑相应用例，追溯到具体字段。增量等价校验比较同一版程序的增量和全量；与上一版的事实摘要变化属于另一项检查。
3. `npm run eval:record` 仅用于本地完整运行，成功时会覆盖归档 JSON 和 HTML。设置 `CI` 或只运行部分阶段时会拒绝记录。不要在持续集成里调用它。独立性能记录可用 `npm run benchmark -- --out docs/gate/evidence/benchmark.json` 更新。
4. 再运行 `eval:audit`、`eval:check`、`eval:diff` 和 `test:map:eval`。请另一位审阅者核对清单、测试断言、候选与原归档的逐例差异后再提交。记录动作本身不表示已经获得批准。

输入指纹按相对路径、长度和原始字节覆盖 `compiler/`、`integrations/mcp/`、`examples/`、`scripts/github/`、`.github/workflows/`、静态历史 `docs/gate/evidence/*.bundle`、`invaria.json`、`package.json`、`package-lock.json` 和 `docs/schema-v3.json`。它不包括工作区状态、依赖安装目录、评估结果、根目录说明文档、输出或本地浏览器二进制。归档用于发现内容漂移，不提供数字签名。
