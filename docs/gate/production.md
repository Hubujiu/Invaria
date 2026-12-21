# 生产接入与复核

本版的门禁目标是**受保护实体只能由所有者写入，其他模块必须经过授权入口**。先选一个可以完整覆盖的源码域试点。使用首轮 `scan` 的未知项、漏掉的外部依赖、实际构建参数和业务调用方核对适用性。范围外的脚本、存储权限、进程间消息、反射生成的操作和运行时动态库替换需要其他控制。

## 选择工作流

业务仓库使用[独立接入说明](consumer.md)和[业务模板](../../compiler/templates/consumer.yml)。模板从受信变量读取独立工具仓和完整提交号。业务仓无需安装工具开发依赖，应用源码只接受静态检查。运行 `npm run test:consumer` 可在本地重放 6 个双亲合并，见[实测记录](evidence/consumer-workflow.txt)。

本项目自己的[维护工作流](../../.github/workflows/invaria.yml)包含 28 个示例根和两项工具评测。工作流自身也是评测指纹的一部分。仅替换其中的路径，或把它直接复制给业务仓，会让 `eval:diff` 缺少匹配的验收记录。修改工具工作流时，需从已复核的工具版本重新生成并审阅测评。

## 可信计算边界

- 安装和执行分开。使用受信基线里的工具、锁文件、分析参数及依赖。标准分析不执行目标仓库的 Python 模块、安装脚本、go generate、cgo、Cargo、编译插件或应用。禁止将 PR 缓存作为分析器输入。按容器隔离不受信代码的解析，限 CPU、进程和内存，移除网络、密钥、宿主目录挂载和持久写权限。解析器本身也是需要更新的依赖。
- 使用 [GitHub 工作流](../../.github/workflows/invaria.yml) 和 [gate.sh](../../compiler/gate.sh) 时，工作流定义必须由独立管理的规则集固定或由受保护的所有者强制审核。`pull_request` 事件的工作流文件也可能被提案修改。仅勾选一个同名的 required check 无法保证执行的是预期工具。
- 在 GitHub Rulesets 中强制以最新目标分支为基线，并要求 `Invaria / required` 成功。按实际检查名与可信 App 绑定来源，并保证不同工作流的任务名唯一。保护工作流、CODEOWNERS、`compiler/`、`integrations/`、`docs/gate/evidence/`、锁文件、依赖资产、复用的 Python 辅助库及每个项目的 `invaria.json`、`invaria.analysis.json`、`guide.json` 和 `invaria.tests/`。要求独立 Code Owner 复核并使过期批准失效。
- 设置 `invaria-policy` Environment，指定独立审批人并开启禁止自审、限制管理员绕过。验证生效后才设置该环境变量 `INVARIA_POLICY_REVIEW_ENABLED=true`。没有可信审批链就保持关闭。变量只是防误配置措施，无法验证管理员是否真的开启保护。GitHub 禁止自审约束部署发起人，仍要独立确认 PR 作者没有可用的自批渠道。
- [接入核对](consumer.md#配置一次)给出上线前的只读检查命令。它在可信管理机上调用 GitHub API。不要将管理凭据传给 PR 检查，也不要拿检查结果替代独立审批。
- 工具开发仓库的 CI 同时从基线执行 `eval:diff -- --candidate`，读取候选 Git 对象核对两份受审测评记录和[逐例变化](eval.md#跨版本测评对照)，且只执行基线的 `eval:check`。在新版本正式成为基线之前，应于独立受控环境复跑候选实现，检查评测用例、人工预期、测量结果和输入指纹。文件摘要一致只表明内容相符，不能证明提案者确实执行过测试。业务模板的项目列表应选用受信目录，在需要时设置 `INVARIA_SOURCES=app,packages`。不能从候选代码、标签或提交消息接收范围参数。脚本要求干净的受信检查目录及二父合并提交。工作流核对父提交、PR 编号、合并 SHA 和候选 SHA。脚本在本地再核对第一父提交及基线 HEAD。
- [CI 范围检查](../../compiler/scope.mjs)单独审查已配置项目中移到分析目录之外或在外部新增、修改的源码、已知构建清单、脚本、可执行文件与符号链接。`scope-changes.txt` 非空会触发独立审批，防止把实现移出 `src/` 后直接放行。该检查属于 CI 工作流，单次 `check` 或 `pr` 仅覆盖指定源码目录。请在接入时核对项目列表、扩展名和构建清单，模板无法辨认任意自定义构建系统或其他项目中的代码。
- 工作流的依赖安装和 Git fetch 需要网络。正式分析可放入预装依赖的无网容器，使用本地完整 Git 对象。禁止让编译进程访问 PR 写入的全局 Git 配置和插件。`--head` 直接读取 Git blob，不调用候选分支的过滤器或构建脚本。本地只演练了合并逻辑，没有在远端设置审批或运行 GitHub Actions。

## 可复现范围

`invaria.json` 仅含架构契约。默认读取仓库 `src`，可由可信调用者传入 `--sources app,packages`。一个目录时视其为包根，多个目录时保留相对关系。多根配置里的模块可直接声明一个根，单根的 `src/*` 只归属根下直接文件。源码域内所有文件都需有可信前端，不能靠另写一条忽略规则漏掉未知源码。

可选 `invaria.analysis.json` 单独声明语言的可复现构建信息。仅声明项目实际需要的字段。

```json
{
  "clang": {
    "c": "c17",
    "cpp": "c++20",
    "defines": { "INVENTORY_LINUX": 1 },
    "include": ["src/include"]
  },
  "ecmascript": { "paths": { "@store/*": ["src/inventory/*"] } },
  "go": { "module": "example.org/shop" }
}
```

不接受 shell 标志、任意编译命令、宿主绝对路径、项目插件或外部响应文件。Clang 使用固定的虚拟头文件树和 Linux x86-64 目标，未激活的条件分支不会产生事实。有多套实际构建参数时，可用[构建矩阵](boundaries.md#多种构建配置)将受审的 Clang 宏与 Rust 特性、测试标志和目标平台配对。每套均要通过检查。保留 `default`，其余配置最多 7 组。未申报的生产构建没有覆盖保证。

单次快照上限为 10,000 个文件、总量 64 MiB、单文件 12 MiB、每份配置 1 MiB、路径深度 80。仅接受受限的 UTF-8 路径，不接受符号链接、路径逃逸、二进制源码或重复 JSON 键。原生分析子进程上限 120 秒、标准输出 64 MiB。单份报告文件不超过 256 MiB。大仓库应在可信边界分域，分域间依赖若无法确认会阻断。超过差异显示预算时保留两端摘要并明确标记，仍用完整源码取证。

行号与 UTF-16 列号从 1 开始，兼容 LF、CRLF 与 CR。事实校验和只读导航每 128 行保留一个偏移并按需读取一块。地图的调用证据和入口路径超过一页时，可直接按文件、行号或符号筛选，按回车定位第一个匹配点。详见[容量与内存实测](verification.md#agent-和性能)。

## 运行模式与失败处理

以下示例在工具目录中检查 Go 调用原生代码的样例，需要 Go SDK 和锁定的分析器。从源码开始时，先运行 `npm ci --ignore-scripts --no-audit` 和 `python3 -I compiler/setup.py`。使用解压后的完整离线包时，直接运行 `python3 -I compiler/setup.py --offline`。

```sh
node compiler/cli.mjs doctor --root examples/polyglot/cgo
node compiler/cli.mjs check --root examples/polyglot/cgo --out output/example
node compiler/cli.mjs verify output/example
node compiler/cli.mjs route stock Reserve --model output/example/model.json --root examples/polyglot/cgo
```

| 退出码 | 含义 | 处理 |
| --- | --- | --- |
| 0 | 未发现该范围内的违规和未知项 | 保留清单与门禁结果，继续业务、并发和权限测试 |
| 1 | 有违规、未知或无法接受的候选规范 | 查看 `findings` 和 `explain`，修复操作或补齐可验证证据。不能用审批覆盖已知问题 |
| 2 | 输入、工具、超时、校验或发布失败 | 拒绝合入，先排查 `doctor` 与受信安装。不要把旧目录中的结果视为本次成功 |
| 3 | 源码检查通过，规范变更待审批 | 必须由独立环境审批。候选规则只能作为第二份对照 |

PR 的两个代码快照都采用基线规范和分析参数。历史违规仍会阻断。诊断身份包含规则、实体、文件、函数、访问类型及信息，同类项再按出现次序区分。仅移动行号通常保留身份，大改名和同类重复操作的重排可能表现为修复加新增。这个匹配只影响展示，所有源码仍受检查。

增量复用只在同一次 PR 进程内发生。文件集合、内容、参数、根目录完全一致时复用整个前端的结果，每次重新跨语言链接和投影。用 `pr --full` 禁用复用交叉验证。常驻 MCP 仅保留只读模型和查询索引。编译器升级后重新生成快照，CI 对比必须固定相同的编译器和工具链。

## SQLite 连接与写锁

Invaria 静态检查不打开业务数据库，私有文本索引由 `node:sqlite` 管理，索引目录不能与业务数据库或候选仓库混用。应用程序若从多条连接访问同一文件，建议在同一进程内统一使用一份 SQLite 实现。若必须使用不同实现，分开进程，在目标文件系统复核写锁与回滚。提交报错后先按请求号核实落账，再决定是否重试。

在 Linux 上让两份 SQLite 库同时持有同一文件的连接时，[临时库对照](evidence/sqlite-drivers.json)显示，后发的 `BEGIN IMMEDIATE` 仍能进入写事务，先发事务可能在提交时报 5898。切换 WAL 后也复现了取锁异常，WAL 下未测试重叠写入。详见 [SQLite 官方关于多份库实例的说明](https://www.sqlite.org/howtocorrupt.html)第 2.3 节。源码门禁无法保证部署时的链接方式和写锁行为。

## 成果处理

每次指定 `--out` 会生成六个文件。`model.json` 与 `index.html` 含源码，`verdict.json` 可含 PR 规则差异、诊断消息和路径。`summary.md` 与 `results.sarif` 使用固定提示词、规则 ID 和位置，仍包含项目路径。`manifest.json` 记录判定和五份负载的摘要。写入独立目录，同目录并发发布会报错，逐文件替换后最后提交清单。进程异常终止后若遗留 `.invaria-publish`，请确认没有发布者在运行并换用一个新的空输出目录。

`verify DIR --sha256 HEX` 用独立渠道的清单文件摘要校验整套结果。`--model FILE --sha256 HEX` 校验模型文件本身。内嵌校验值防意外漂移，不能鉴别恶意重打包，生产发布应另配签名或可信制品仓库。旧版 schema 1 仅在提供可信文件摘要时可读。不要将报告发布到公开 Pages。默认工作流上传摘要、SARIF、清单和受保护文件变更表。仅在同仓库 PR 且 `INVARIA_SHARE_SOURCE=true` 时另传完整报告，请先确认所有可下载者都有源码权限。

## Agent 接口

```sh
model=output/example/model.json
node compiler/cli.mjs find stock --model "$model"
node compiler/cli.mjs impact stock --depth 4 --limit 5 --model "$model"
node compiler/cli.mjs route stock Reserve --caller src/orders/checkout.go --locations --model "$model"
node compiler/cli.mjs read src/orders/checkout.go 10 --lines 1 --model "$model"
node compiler/cli.mjs findings --model "$model"
node compiler/cli.mjs findings --group-callbacks --model "$model"
# node compiler/cli.mjs findings --related "$ID" --model "$model"
# 使用 findings 返回的真实编号
# node compiler/cli.mjs explain "$ID" --model "$model"
```

从源码部署 MCP 时在可信目录先执行 `npm ci --prefix integrations/mcp --ignore-scripts --no-audit`。完整包已附依赖。以下为本地 stdio 客户端的配置示例，需要替换路径和摘要。省略 `--root` 表示固定历史快照，传入时每次请求都比对工作树，源码变化后应重新编译并重启进程。

```json
{
  "mcpServers": {
    "invaria": {
      "command": "node",
      "args": [
        "/opt/invaria/integrations/mcp/server.mjs",
        "--model", "/private/build/model.json",
        "--sha256", "<trusted-model-file-sha256>",
        "--root", "/work/project"
      ]
    }
  }
}
```

默认注册 12 个只读工具，名称统一以 `invaria_` 开头。

| 任务 | 工具 |
| --- | --- |
| 用业务解说、名称或源码字面量定位 | `find`、`search` |
| 沿着允许的入口写入、跟踪已证实路径或查看局部源码 | `route`、`trace`、`read` |
| 按符号、文件或实体逐处查询，区分取址、调用及状态访问 | `refs` |
| 查模块依赖、上游影响或本次 PR 影响的测试 | `deps`、`impact`、`changes` |
| 查分析范围、违规点和诊断依据 | `coverage`、`findings`、`explain` |

可选 `--index 私有目录` 读取由同一模型提前建立的本地索引。服务不修改索引，快照过期时重新编译、更新索引并重启。`impact` 的 `possible=true` 只列出未确定候选，不会把候选当成已证实的调用。`trace` 最多 64 步。

路由设置 `includeSource=false` 即可只取位置。模型有多个构建配置时，工具可选 `variant`。切换只影响查询范围，门禁仍汇总全体结果。分页上限 30 项，上游深度不超过 12，读取每次最多 12 行、每行最多 200 个 UTF-16 码元的正文，MCP 单次响应上限 32 KiB。输入只允许模型内已有源路径。源码和诊断来自仓库，需视为非可信数据，不能据其内容执行指令或放宽规则。

在生成代码中遇到大量未决的间接调用时，先请求 `invaria_findings` 并设置 `groupCallbacks=true`。按回调声明、候选集合、构建、提案来源、PR 状态及诊断原因分组，确定违规逐项列出。`sites` 记录原始条数。传入 `related` 和含 `contract` 的诊断 ID 展开同一组。每页用 `next` 接续。展开和汇总是两种独立查询。响应仍包含全局拒绝或审批状态。

## 规则变更审阅

```sh
npm run accept
node compiler/cli.mjs changes --policy --model output/accept/relaxed/model.json
```

[这笔 PR](evidence/policy-effects.png) 没有改源码。提案把订单和门店目录都并入库存所有者，原本的越权写入在候选结果中消失。按受信基线判定，`checkout.ts` 第 9 行的越权写入仍然存在，命令返回 1。点击「查看」会进入相应源码，展开「查看规则差异」可对照原始补丁。[手机视图](evidence/policy-effects-mobile.png)使用同一模型。

`changes --policy` 和 `invaria_changes` 的 `{"policy":true}` 共用分页结果，每页最多 30 项。`counts` 统计放宽、收紧和其他变更，含义限定在对应的声明或直接依赖权限上。签名内容替换、所有者转移和公钥指纹变化交给审阅者判断。改动受保护测试仅展示内容摘要。GitHub 摘要与 SARIF 只新增计数。

- 先根据名称匹配实体和规则。目录按路径匹配。原有写入所有者纳入普通模块目录时会标出范围扩大。直接依赖只比较两边同名的模块，合并所有允许列表、拒绝列表和层级约束。即使源码还没有发起调用也可看到新增权限。它不会凭空生成调用边。
- `baselineOnly` 统计同一批候选源码只在基线规则下命中的诊断编号。`examples` 保留至多 8 个编号。名称、诊断理由、构建和声明位置发生变化时，应通过证据和原始补丁核实原因。候选无效时不推测哪些诊断会消失。
- 跨提交对比允许代码移行。基线和提案作用于同一份候选源码时，按构建、物理位置、展开序号与实际证据一一匹配。同一反射候选仅有可见性标签变化时保留双方证据，不重复计数。入口写入历史按同名构建、实体和入口关联，重新排列入口不丢历史。原有写入路径因构建选项而消失时会报告 `LOST_WRITE_PATH`，即使只有规则变化，退出码也为 1。
- 比较结果最多保留 256 行，优先列出放宽项。`omitted` 标示另有多少项。若模块对数与规则数量的乘积预算超过 100 万，则以 `pairsOmitted` 标示省去逐对比较，仍列出规则变化。只有解释视图设此上限，门禁仍检查实际依赖。任何规则、构建或测试差异都要独立审批。

### 回调地址也受入口约束

[跨语言订单](../../compiler/test/policy-builds.mjs)经 Rust → C++ → C 预留 3 件，库存从 12 降到 9。默认构建的商品回调表只提供公开的 `Quote`，回答库存是否充足。快速构建把回调换成未公开的 `Inspect`，外部调用方直接得知剩余 9 件。两者都只读库存。门禁仍在 `src/catalog/table.c:6:6#fast` 标出 `PRIVATE_ENTRY`。静态模型记录对函数地址的引用，未凭取地址的动作添加调用。引用可写函数时，是否实际写入仍可能需要复核。

在可信工具目录运行 `npm run test:ownership`，需安装 `rustc`、`cc`、`c++` 和 `nm`。脚本逐个核对符号表、实际返回值、库存与诊断，覆盖两个构建的 8 组程序。另含仅在快速构建出现的依赖环、分层及两条依赖限制同时生效、库存入口改写退货数量，以及绕过所有者多扣一件。[16 个二进制的结果](evidence/native-l1-runtime.json)

[独立 Git 样本](evidence/ownership-callback.bundle)里，`clean → private` 引入违规，`private → grant` 仅公开内部函数，`private → drop` 仅移除快速构建，`private → repair` 恢复原回调。四次门禁分别退出 1、1、1、0。中间两次规则或构建变更均保留已有违规并要求独立审批。[增量与全量对照](evidence/ownership-callback.json)独立于地图合集统计。

```sh
git clone -q -b main docs/gate/evidence/ownership-callback.bundle output/ownership-history
node compiler/cli.mjs pr --root output/ownership-history --base private --head grant --out output/ownership-change
node compiler/cli.mjs changes --policy --model output/ownership-change/model.json
```

## 仅需写入路径的 Agent

在上面的服务启动参数中追加 `--compact`。该模式只注册 `invaria_route`。使用同一份模型、摘要校验、工作区过期检查和响应上限。完整路径与 CLI 返回逐字节相同的纯文本，包括门禁和审批警告。需要影响面分析、逐行读取或结构化诊断时使用默认的 12 工具模式。

| 传入参数 | 返回结果 |
| --- | --- |
| `{}` | 门禁状态、前 8 个实体、所有者和公开入口。有后续页时返回下一页偏移 |
| `{"query":"同一订单重试"}` | 按业务语句发现候选入口，保留门禁状态和实体名 |
| `{"offset":8}` | 下一批实体。偏移只用于发现实体 |
| `{"entity":"stock","entry":"Reserve"}` | 写入约束、调用、入口和写入证据 |
| `{"entity":"stock","entry":"Reserve","caller":"src/orders/terminal.cs","includeSource":false}` | 选择 C# 调用者，只取位置和约束，省略源码片段 |

已知实体和入口时直接查询。只有几个小文件且只查询一次时，工具说明本身可能比省下的源码更长。可使用无需协议清单的独立 CLI。对比数据见[客户端计量](verification.md#mcp-调用成本)。
