# Invaria 命令行

请准备 npm 和 Node.js 24 或更新版本。安装包随附 TypeScript、Dagre、Graphlib 和 diff。完整版在解压后的 `Invaria/` 根目录提供 `invaria-0.6.0.tgz`。从源码构建时，先在受信工具仓安装依赖，再用 `npm run pack:cli` 生成 `output/invaria-0.6.0.tgz`。请先从可信渠道核对安装包摘要。

先进入安装包所在目录。下列命令创建临时工具目录，显式指定 npm 的安装位置，以免修改上层项目。长期使用时可把 `tools` 换成业务仓库外独立空目录的绝对路径。后续命令均在该工具目录运行。

```sh
archive="$PWD/invaria-0.6.0.tgz"
tools=$(mktemp -d)
cd "$tools"
npm install --prefix "$PWD" --no-save --offline --ignore-scripts --no-audit --no-fund "$archive"
bin=./node_modules/.bin/invaria
sample=node_modules/invaria/examples/polyglot/typescript
"$bin" --version
"$bin" doctor --root "$sample"
"$bin" check --root "$sample" --out build/invaria
"$bin" verify build/invaria
"$bin" route stock Reserve --model build/invaria/model.json --root "$sample"
```

打开 `build/invaria/index.html`。模型和地图包含完整源码，仅限有源码权限的读者。`verify` 逐项校验报告，返回原门禁退出码。来自另一台机器的模型或报告应通过 `--sha256` 校验独立渠道提供的模型或清单文件摘要。

## 接入自己的仓库

把 `project` 换成业务仓库的绝对路径。下面两份 JSON 都写到工具目录，不会改动业务仓库。

```sh
project=/path/to/project
"$bin" languages
"$bin" scan --root "$project" > facts.json
"$bin" draft --root "$project" > proposal.json
```

复核事实覆盖、所有者、公开入口和目录边界，人工合并提案到项目根的 `invaria.json`。实体名区分大小写。内置 TypeScript 样例的草稿会从绑定推断出 `Stock`。下面的规则将实体命名为 `stock`，查询时使用这个名字，绑定仍为 `ledger#Stock`。

默认覆盖 `src`。如需检查 `app` 和 `lib`，在 `scan`、`draft`、`check` 和 `pr` 命令中统一追加 `--sources app,lib`。仅查询 `--model` 时省略此参数。需要与本地源码核对时，同时指定 `--root` 和 `--sources`。未识别的扩展、符号歧义或配置错误会阻断。请使用明确的受保护源码目录，不要指向仓库中的构建产物。

```json
{
  "modules": { "orders": "src/orders", "catalog": "src/catalog", "inventory": "src/inventory", "ledger": "src/ledger" },
  "entities": { "stock": { "binding": "ledger#Stock", "owner": "inventory", "public": ["Reserve"] } }
}
```

先用 `check` 检查工作区。下面的 `pr` 对比最近一笔本地提交与其第一父提交，需要 Git 历史和已纳入基线的 `invaria.json`。未提交的编辑只参与工作区检查。正式 CI 应比较受信基线和经核验的合并提交。

```sh
"$bin" check --root "$project" --out build/check
"$bin" pr --root "$project" --base HEAD~1 --head HEAD --out build/review
"$bin" find stock --model build/review/model.json
"$bin" impact stock --depth 4 --model build/review/model.json
"$bin" changes --policy --limit 5 --model build/review/model.json
"$bin" findings --model build/review/model.json
```

PR 使用基线规范判定，另行报告候选规范差异。退出码 0 通过，1 违规或无法确定，2 工具或输入错误，3 待独立审批。查询也会保留原门禁退出码。检查被阻断或待审批的报告时请逐条运行，启用 `set -e` 的脚本会在首个非零退出码处停止。用 `--help` 查看完整命令。

### 审阅规则变更

`changes --policy` 根据同一批候选源码，列出基线与提案之间的目录归属、写入所有者、公开入口、直接依赖权限、构建、签名、验证条件及受保护测试变动。先看 `counts.widened`，再用 `examples` 中的诊断编号调用 `explain`。`baselineOnly` 只表示该编号没有在提案中出现，原违规仍按基线裁定。只修改空白也要求独立审批。只指定 `--variant` 不会缩小规则对照范围。结果最多保留 256 项，截断时看 `omitted` 和 `pairsOmitted`。用 `findings stock --model build/review/model.json` 按实体筛选，也能查到仅在候选规则中出现的实体诊断。候选规则无法授予该实体的导航权限。

## 可选工具

- CPython 3.12 支持 Python 语法、限定的 Django、SQLAlchemy、aiosqlite 和 ctypes 用法。Java 和 Go 分别需要 JDK 21 和 Go SDK。JDBC、`node:sqlite`（含 SQLTagStore）、aiosqlite 和 `database/sql` 的 SQLite 分析还需安装下述锁定分析器。正式检查无需 JDBC 或 Go 数据库驱动。可通过 `INVARIA_PYTHON`、`INVARIA_JAVA` 和 `INVARIA_GO` 指定可信可执行文件。
- Rust、C、C++、C#、Kotlin、Scala、Swift、PHP、Ruby、Lua、Dart 和 SQLite 需要额外的锁定分析器。在安装机器上执行 `python3 -I node_modules/invaria/compiler/setup.py`，或加 `--offline --assets /path/to/Invaria/vendor` 使用完整版中的本地资源。已验证 Linux x86-64、CPython 3.12、pip 和 dpkg-deb。C/C++ 的头文件来自固定版本的 Linux sysroot。
- `doctor` 在安装包自带的可信样例上验证真实的绑定与写入，不执行待审项目。语言支持范围以随完整版提供的适配器文档为准。主机、服务和宏行为超出可证明范围时需人工复核。

## 构建配置和动态调用

安装额外分析器后可以检查自带的双配置仓库。下面的 `dispatch` 示例还需 JDK 21，`jdbc` 还需 JDK 21 和 Go SDK。Rust 展开器使用随包的 `compiler/adapters/extra/mbe/engine.wasm`，许可证见同目录的 `THIRD-PARTY.txt`。正式分析无需 Cargo、Rust 编译器或应用依赖。

```sh
native=node_modules/invaria/examples/boundaries/native
"$bin" check --root "$native" --out build/native
"$bin" route stock Reserve --model build/native/model.json --variant fast --locations
"$bin" check --root node_modules/invaria/examples/boundaries/dispatch --out build/dispatch
"$bin" check --root node_modules/invaria/examples/boundaries/sqlalchemy --out build/orm
"$bin" check --root node_modules/invaria/examples/boundaries/jdbc --out build/jdbc
"$bin" route stock Reserve --model build/jdbc/model.json --locations
```

`invaria.analysis.json` 是可选的受保护文件。双配置的示例将 Rust 特性 `fast` 和 C 的 `FAST` 宏按配置名对应。`--variant` 只切换导航所用的图，门禁总是检查所有配置。若 `findings` 中有无法确定的调用，使用 `explain ID` 查阅来源和可核实的候选声明。候选不会构成已验证的调用路径。

Rust 的 `target` 可显式声明平台，例如 `x86_64-unknown-linux-gnu`。未声明且影响结果的平台条件需要复核。`doctor` 会校验随包分发的 Rust 宏引擎和 C / C++ SQLite 头文件。检查不会运行应用代码、宏插件、驱动或数据库。

`findings --group-callbacks --model FILE` 汇总重复的开放回调。用响应中带 `contract` 的行的 `id` 查询 `findings --related ID --model FILE`，再用 `--offset` 和 `--limit` 翻页。配置、候选声明或 PR 状态不同的诊断分开列出，门禁判定保持不变。

CI 应从可信基线加载工具，固定工具链，独立审批规则和工具变更，不运行候选分支的安装脚本、构建或测试。离线检查无需大模型或网络。

## 用业务短语定位入口

```sh
model=build/invaria/model.json
"$bin" find '预留库存' --limit 1 --model "$model"
"$bin" search '预留库存' --locations --model "$model"
"$bin" contracts --root "$sample"
"$bin" contracts --model "$model"
"$bin" refs stock --kind write --module inventory --model "$model"
"$bin" refs src/inventory/api.ts --direction out --model "$model"
"$bin" deps inventory --model "$model"
"$bin" trace 'src/inventory/api.ts#Reserve' stock --model "$model"
"$bin" coverage --model "$model"
```

`find` 返回匹配的实体、符号、受信契约意图、有效解说和源码命中。入口行的 `routes` 可以直接传给 `route`。`search` 查找字面量，每个源代码行返回首个位置。两者支持 `--module`、`--limit` 和 `--offset`。字面量仅折叠 ASCII 大小写，列号从 1 开始，按 UTF-16 计数。`search` 和 `refs` 支持通过 `next` 继续翻页，偏移上限为 67,108,864。

`refs` 按源码位置列出每一次使用，保留同一函数内多次访问。参数接受实体名、精确文件名或 `find` 返回的完整符号 ID。默认 `in` 查谁使用目标，`out` 查该文件或函数使用了谁。`--module` 限定另一端所属模块。`--kind` 可以选择 `call`、`reference`（取得函数地址）、`read`、`write` 或 `unknown`（已定位状态，操作未确定）。未决分派的候选不会计入调用。宏展开和跨语言位置会携带已有的来源或 ABI。`findings` 至多列出同一构建、位置和展开序号下 8 个基线诊断 ID，更多时 `findingCount` 给出总数。用 `explain ID` 核实原因。

连续翻页时，常驻的 MCP 读者会记住同一个构建中最近一组引用查询的位置。首次请求统计完整匹配数，每 128 个匹配保存一次游标。换目标、方向、类型或模块时替换游标，短命令行进程间不共享此缓存。

`trace` 只遍历能确认的调用和末端状态访问。跨语言、数据库边会保留已知的动态库、数据库名和操作方法。用 `impact stock --possible` 单查未决分派。候选调用也消耗一层深度，例如 `--depth 1` 不会列出经中间方法才可能触及实体的调用，`depthLimited` 提示可增大深度。`changes --model build/review/model.json` 读取 PR 变更前后的文件依赖，能找回已删除文件的调用者和受影响的验证测试。它采用保守的文件粒度，不能替代完整测试。

可选的持久化字面索引仅供本机查询。将其保存在仓库外权限为 0700 的私有空目录，避免使用来自不可信分支的 SQLite 文件。模型变化时重新执行 `index`，它会复用未变的文件。查询会校验模型和数据库摘要，再对候选源文件逐行确认。短于三个 Unicode 码点的查询直接读模型。索引不存储原文，但文件名和词片段仍可能泄露业务信息。不要上传或随 PR 分发。

```sh
cache=$(mktemp -d)
"$bin" index --model "$model" --index "$cache"
"$bin" search '预留库存' --model "$model" --index "$cache"
```

索引以 SQLite 独占锁协调写入。第二个写入进程会收到错误，读者可继续使用原快照。构建进程意外退出后，在同一目录重新执行 `index` 即可清理未提交的草稿。文件校验失败、有意外的 WAL 或链接时，使用新的私有目录从受信模型重建。

`contracts --base REV --head REV` 输出基线约束下的待验证主体。使用已生成的模型可直接查询所有构建。导航和建索引都保留原始门禁退出码。只读访问不会把违规 PR 变成通过。跨信任域传递时，另用独立渠道核对模型文件摘要。
