# 用小型状态机复核一条业务承诺

先选一个可以被推翻的承诺。例如，最后一个座位最多确认一位顾客。把允许交错的步骤写进一份有源码依据的 JSON，运行 [formal.py](../scripts/formal.py)。检查器会输出 TLA+ 规格、状态数量以及首条最短反例。在图上定位违反承诺的写入，再沿时间顺序解释此前的读取和暂停。

## 运行示例

以下命令从 Invaria 仓库根目录运行，需要 Python 3.12。错误版（`examples/rough-model/broken.py`）和修复版（`examples/rough-model/fixed.py`）都是本仓库自带的最小实现。若仅复制了 Skill，可在自己的目录按下文编写模型。每次 `--out` 指向新目录，省略时只向标准输出写 JSON。

```sh
python3 -B -X utf8 skills/invaria-flow/scripts/formal.py examples/rough-model/broken.json --repo examples/rough-model --out output/seat/broken
python3 -B -X utf8 skills/invaria-flow/scripts/formal.py examples/rough-model/fixed.json --repo examples/rough-model --out output/seat/fixed
```

第一条命令预期返回 **12**。请独立运行第二条命令，以免 shell 因非零退出码跳过对照。每个目录中有 `Rough.tla`、`Rough.cfg` 和 `result.json`。默认 `checker=invaria-bfs`，由标准库广度优先搜索检查 JSON 模型。导出规格后，另行调用 TLA+ 工具才能标记为外部复核。

| 检查结果 | 退出码 | 图上如何表达 |
| --- | ---: | --- |
| `counterexample` | 12 | 标出最后一步的文件与行号，用“模型反例”标识风险，列出完整交错和每次状态变化。 |
| `pass` | 0 | 写明“给定边界内未违反该不变量”，显示假设、变量范围和可达状态数。 |
| `inconclusive` | 3 | 标明“未完成”和 `reason`，例如初态异常、没有状态变化、越界、达到预算或外部复核不一致。 |
| 输入无效 | 2 | 校正缺失字段、无效哈希、定位错误、未知表达式、错误工具版本或输出路径。无检查结论。 |

### 本例可以复核什么

A、B 在同一事件循环内各预订一次，共用一张确认名单。第 7 行 `await asyncio.sleep(0)` 是暂停点。没有线程竞争、取消、支付或额外写入。修复依赖同一线程中复查与追加之间不会再暂停。跨进程或共享数据库需要另建模型。

| 步骤 | 代码位置 | A | B | 已确认 |
| --- | --- | --- | --- | ---: |
| 初态 | 空名单 | 尚未开始 | 尚未开始 | 0 |
| A 检查 | `examples/rough-model/broken.py` 第 5 行 | 看到空位，暂停 | 尚未开始 | 0 |
| B 检查 | `examples/rough-model/broken.py` 第 5 行 | 暂停 | 看到空位，暂停 | 0 |
| A 写入 | `examples/rough-model/broken.py` 第 8 行 | 已确认 | 暂停 | 1 |
| **B 写入时违反承诺** | `examples/rough-model/broken.py` 第 8 行 | 已确认 | 已确认 | **2** |

修复版第 8 至 10 行（`examples/rough-model/fixed.py`）在恢复后复查，B 返回 `FULL`。两份模型使用相同假设、取值域和 `OneSeat` 不变量。本地搜索、everystate 0.4.12 和 TLC 2.19 对这两份规格得到相同结果。

| 模型 | 生成状态数，含重复 | 已发现不同状态 | 结论 |
| --- | ---: | ---: | --- |
| `examples/rough-model/broken.json` | 12 | 11 | 第 4 个动作违反 `Safe_OneSeat`，搜索提前结束。 |
| `examples/rough-model/fixed.json` | 13 | 10 | 穷尽本模型的可达状态，所有动作均有机会执行。 |

## 从 Python 异步函数起草候选

[formal_extract.py](../scripts/formal_extract.py) 静态识别一类“先检查，等待后写入”的函数。先明确是否真的要求两次调用至多一次成功写入，并选择共享输入的情景。工具不会从函数名、返回文案或表结构推断这条约束。

```sh
python3 -B -X utf8 skills/invaria-flow/scripts/formal_extract.py broken.py::reserve --repo examples/rough-model --scenario first-append --out output/seat/candidate.json
python3 -B -X utf8 skills/invaria-flow/scripts/formal_extract.py fixed.py::reserve --repo examples/rough-model --scenario first-append --out output/seat/control.json
```

两个输出都可编辑。省略 `--out` 可直接查看 JSON。先核对 `assumptions` 和 `actions`，确认调用者共享同一对象、检查与写入之间确实能暂停、复查与写入之间不会再次让出、两次请求不会被上游串行化。再把候选作为模型检查。

```sh
python3 -B -X utf8 skills/invaria-flow/scripts/formal.py output/seat/candidate.json --repo examples/rough-model
python3 -B -X utf8 skills/invaria-flow/scripts/formal.py output/seat/control.json --repo examples/rough-model
```

| 显式选择的假设 | 允许的占用条件 | 对应写入 |
| --- | --- | --- |
| `first-append`，同一张初始为空的内置列表 | `if entries`、`len(entries) >= 1`、`len(entries) > 0` 或 `len(entries) != 0` | `entries.append(item)` |
| `same-key`，同一个初始为空的内置字典，使用相同的内置字符串或整数键 | `if room in owners` | `owners[room] = attendee` |

两个情景都用 `writes` 累计写入次数。相同键覆盖后字典仍只有一个键，两个调用依然可能都报告成功。可用下面的例子试第二种情景，将代码保存为 `claim.py`，传入 `claim.py::claim --scenario same-key` 并指定相应的 `--repo`。

```python
from asyncio import sleep as pause

async def claim(owners: dict[str, str], room: str, attendee: str):
    if room in owners:
        return "TAKEN"
    await pause(0)
    owners[room] = attendee
    return "ASSIGNED"
```

范围限于无装饰器的顶层异步函数，按顺序出现单条件直接拒绝、显式导入的 `asyncio.sleep` 等待点、可选的同条件复查、一次简单写入和常量返回。只允许非负数值常量作为等待时长。集合和键必须直接来自参数。字典键、读写目标或类型注解不同，模块含未支持的导入与初始化，函数含额外调用、未知等待、锁、事务、复杂表达式或其他副作用时，工具会拒绝生成。此时保留未知边界，改按实际代码手写模型，避免删减保护或副作用来套用模式。

下面的命令把两份已核对的模型映射到图中。运行 `analyze.py` 时可以用候选文件替换两个 `--model` 参数。手写版的动作与变量名对应后文的实测日志，候选版使用独立名称。

```sh
python3 -B -X utf8 skills/invaria-flow/scripts/analyze.py examples/rough-model --include broken.py --include fixed.py --labels examples/rough-model/labels.json --model examples/rough-model/broken.json --model examples/rough-model/fixed.json --out output/seat/atlas
```

### 通过时还要查调用方

Invaria 仓库的 `node --test tests/formal-scope.test.mjs` 用四个临时 Python 模块接收两条同号发票通知，在内存里记录账目。登记函数缺少复查时，两次登记都成功，账本出现两笔各 1250 分的记录，反例落在 `claims.py` 第 8 行。加入复查后只有一次登记成功，正常调用方只写一笔。

只把调用方的入账移到判断登记结果之前，登记模型仍通过，登记轨迹及两次响应都相同，账本却又写了两笔。**通过只覆盖登记动作和“同键最多写一次”这个不变量。** 沿调用链还需检查拒绝是否真正阻止后续写入，并独立核对业务数据。指定 `INVARIA_TEST_EVERYSTATE` 可同时复核实际登记轨迹。两个不同单号应分别入账，超出了同键假设。

## 为其他语言或业务写模型

1. 先从入口跟到读写点，确认能否同时访问同一对象、同一条记录或同一把锁。写清假设、参与方数量、重试上限和省略的异常。把无保护的“读后写”拆开。一个动作内的所有赋值同时发生，右侧读取动作前的状态。只有代码提供不可分割的保证时才能合并步骤。
2. 用 `examples/rough-model/broken.json` 作为 `invaria-model/1` 模板。模型、动作和不变量都要求唯一可识别的 `id` 和可读的 `title`。标识符和变量名以 ASCII 字母开头，后接字母、数字或下划线，最多 48 字符。模型只包含 `schema`、`id`、`title`、`sources`、`assumptions`、`initial`、`bounds`、`actions`、`invariant`。
3. `sources` 逐个列出动作引用的仓库相对 POSIX 文件名与原始字节 SHA256。每个动作的 `file`、从 1 开始的 `line` 和去首尾空白后的完整行 `match` 必须相符。仅支持普通 UTF-8 文件。修改后要回读条件、原子范围和失败路径，再更新绑定。
4. 在 `assumptions` 列出边界和缺口。`bounds` 为每个变量列出不重复、同类型的合法值，`initial` 各取其中一个。可用布尔量、−10000 至 10000 的整数、由 ASCII 字母数字及 `_`、`-` 组成的短枚举。取值域应覆盖可能违反承诺的值。本例保留了确认数 2，防止把超卖当成建模越界。
5. 每个动作含 `id`、`title`、`file`、`line`、`match`、布尔条件 `when` 和赋值表 `set`。未赋值的变量保持不变。按动作声明顺序打破最短路径并列。条件和赋值只允许下表表达式。字符串 `"$A"` 读取变量 A，`"waiting"` 为常量。
6. 设置 `invariant` 的 `id`、`title` 与引用状态的布尔表达式 `check`。先用能违反承诺的对照确认检查有辨别力，再保持承诺与边界不变，检查修复或拟议方案。复核 `unvisited`，其中列出搜索停止时尚未启用过的动作。

| 表达式 | 支持的形式 |
| --- | --- |
| 同类型相等与不等 | `["=", "$A", "waiting"]`、`["!=", "$A", "$B"]` |
| 整数比较与运算 | 二元 `<`、`<=`、`>`、`>=`、`+`、`-`，如 `["+", "$confirmed", 1]` |
| 布尔运算 | 一元 `not`、二元 `and` 和 `or`，如 `["and", ["=", "$A", "waiting"], ["=", "$confirmed", 0]]` |

检查仅覆盖单个安全不变量。生成的配置先检查 `TypeOK`，允许正常终态，因此关闭死锁检查。活性、公平性、最终完成、源程序与模型的语义等价都没有被证明。每个模型最多 512 KiB、24 个变量、每域 128 个值、64 个动作、16 层嵌套。默认最多 10000 个不同状态，可调 `--max-states` 到 50000。表达式预算为 800 万个节点。超出检查预算或动作写出取值域时保留未完成状态，禁止拿边界裁掉失败分支。

## 用 everystate 或 TLC 交叉复核

设计参考 [everystate 的建模步骤](https://github.com/mattzcarey/everystate/blob/e89e0c57b6edce0baa0879da4561049cced9deaf/skills/formal-verification/SKILL.md#how-to-do-it)和[命令行 JSON 协议](https://github.com/mattzcarey/everystate/blob/e89e0c57b6edce0baa0879da4561049cced9deaf/README.md#for-scripts-and-agents)。固定 [npm everystate 0.4.12](https://registry.npmjs.org/everystate/0.4.12) 所声明的 `gitHead` 为 [e89e0c5](https://github.com/mattzcarey/everystate/tree/e89e0c57b6edce0baa0879da4561049cced9deaf)，MIT 许可。可选工具仅在显式指定时运行。

```sh
npm install --prefix output/seat-tools --ignore-scripts --no-audit --no-fund --no-save --package-lock=false everystate@0.4.12
checker=output/seat-tools/node_modules/everystate/native/linux-x64/everystate
python3 -B -X utf8 skills/invaria-flow/scripts/formal.py examples/rough-model/broken.json --repo examples/rough-model --everystate "$checker"
python3 -B -X utf8 skills/invaria-flow/scripts/formal.py examples/rough-model/fixed.json --repo examples/rough-model --everystate "$checker"
INVARIA_TEST_EVERYSTATE="$checker" node --test tests/formal-model.test.mjs
```

按平台选择 `linux-x64`、`linux-arm64`、`darwin-x64`、`darwin-arm64` 或 `win32-x64/everystate.exe`。传入原生文件，不传 npm 启动脚本。[复核适配器](../scripts/formal_everystate.py)核对 npm 包内对应二进制的 SHA256，仅在临时目录执行校验过的副本和程序生成的规格。外部复核限时 15 秒，逐项比较退出码、状态数、不变量和完整反例。超时或不一致会显示未完成。

若本机已有 [tla2tools 1.7.4](https://github.com/tlaplus/tlaplus/releases/tag/v1.7.4)，核对 JAR 的 SHA256 为 `936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88`。将 `TLA2TOOLS` 设为绝对路径，在上面生成的独立目录运行以下命令。TLC 单独复核，不修改原报告。

```sh
(cd output/seat/broken && java -Xmx256m -XX:+UseParallelGC -cp "$TLA2TOOLS" tlc2.TLC -workers 1 -seed 7 -config Rough.cfg Rough.tla)
(cd output/seat/fixed && java -Xmx256m -XX:+UseParallelGC -cp "$TLA2TOOLS" tlc2.TLC -workers 1 -seed 7 -config Rough.cfg Rough.tla)
```

## 对照实际执行记录

示例记录器（`examples/rough-model/tests/observe.py`）只运行两份自编并校验哈希的 asyncio 样例。CPython 3.12 的跟踪钩子记录暂停与返回时的名单、返回值及状态。先完成上文的模型输出和工具校验，再运行以下命令。

```sh
python3 -I -B examples/rough-model/tests/observe.py broken > output/seat/broken/observed.jsonl
python3 -I -B examples/rough-model/tests/observe.py fixed > output/seat/fixed/observed.jsonl
"$checker" conform -json -trace output/seat/broken/observed.jsonl output/seat/broken/Rough.tla
"$checker" conform -json -trace output/seat/fixed/observed.jsonl output/seat/fixed/Rough.tla
"$checker" conform -json -trace output/seat/broken/observed.jsonl output/seat/fixed/Rough.tla
```

两次实际运行均记录初态和四次动作。错误版两人都返回 `CONFIRMED`，五条记录都能沿模型到达，第五条违反承诺，退出 12。修复版第二人返回 `FULL`，五条均符合，退出 0。最后一条命令刻意交叉使用旧日志和修复模型，预期退出 20，第五条只能执行 `Act_BRecheckFull`。这组观察只覆盖该次调度。其他仓库仅使用已授权获得的日志，按 [conform 协议](https://github.com/mattzcarey/everystate/blob/e89e0c57b6edce0baa0879da4561049cced9deaf/skills/formal-verification/SKILL.md#check-the-real-code-against-the-model)映射同版本动作和状态，勿把假设的路径当作实测。

## 集成与证据复核

调用 `check_model(root, model, allowed_paths=paths)` 时传入分析快照和允许的文件集合。可传 `everystate=path` 选择复核。图上按 `trace` 的动作顺序使用 `file`、`line`、`before`、`after`，保留同一行的多次执行。反例末项指向首次违反承诺的动作，之前的步骤说明可能成因。版本切换后重新加载对应模型和源码。

`verify_model(root, model, report, allowed_paths=paths)` 离线重算状态搜索，核对源文件、规范化 JSON 指纹、规格、报告和可回放的外部摘要。成功返回 `True`，不匹配时拒绝。该校验可发现内容不一致，无法证明某次外部调用的历史真实性。需要独立复现时重新传入已校验的工具。
