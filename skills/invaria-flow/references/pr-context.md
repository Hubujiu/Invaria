# 只看一个 PR 的功能影响

先找变更引出的新问题，再看条件、出口、相关调用和断言。以售票示例为例，候补登记写进了台账，窗口却可能没有答复。只读新增的三行代码会漏掉这个问题。

Java 同名重载在变更前后的排列可能不同。按限定名、声明种类和参数类型核对两侧，标识中的顺序号仅在所属快照内有意义。签名无法唯一配对时，保留两边的声明位置并说明歧义，先核对两处源码再判断是否删除了调用。Java 依赖按[解析说明](universal.md)准备。

## 复现候补遗漏和修复

在 Invaria 仓库根目录执行，使用 Python 3.12、Git 和仓库附带的本地历史。输出目录须为新目录。已有示例克隆可跳过第一条命令。

```sh
git clone --no-checkout vendor/ticket-office.bundle output/review-tickets
python -B -X utf8 skills/invaria-flow/scripts/analyze.py output/review-tickets --base HEAD~2 --head HEAD~1 --engine native --policy examples/ticket-office/policy.json --out output/review-change
python -B -X utf8 skills/invaria-flow/scripts/analyze.py output/review-tickets --base HEAD~1 --head HEAD --engine native --policy examples/ticket-office/policy.json --out output/review-fix
```

打开各目录中的 `index.html` 或读取 `analysis.json` 的 `pr`。用 `--verify` 替代 `--out` 可以原地核对同一份产物。只需机器可读的分析时加 `--facts-only`。自动检查可用 `--fail-on new`，上例第一组会因新增的确定性静态问题返回退出码 4。

| 检查点 | 引入候补的提交 31e04f4 | 修复提交 961dce7 |
| --- | --- | --- |
| 哪条路变化 | `booking.py` 第 7–9 行在余座不足且允许候补时登记，返回 `WAITING` | 该函数没有改动 |
| 谁接收结果 | `counter.py` 的 `purchase` 没有改动。第 7 行调用订票，第 8 行起只处理两种旧结果，收到 `WAITING` 时隐式返回 `None` | 第 12–13 行补上候补答复 |
| 测试实际检查什么 | `test_tickets.py` 第 21 行仅检查入队名单 | 第 20 行新增对窗口答复的断言 |
| 还有哪些约束 | 项目规则另检出两条越层调用和一个依赖环 | 两条越层调用和依赖环均未再报告 |

实际 PR 请传入该 PR 的比较起点和分支尾提交。脚本直接比较两个提交的树。如果基准分支还在推进，可以先用 `git merge-base` 找到分叉点，再把其完整提交号传给 `--base`。报告中的 `base`、`head` 固定了本次比较的版本。

单独安装技能后，在待查仓库外设置好技能路径 `$skill`、仓库路径 `$repo`、两个提交号 `$base` 和 `$head`，以及新输出目录 `$out`。大仓库可这样运行。

```sh
python -B -X utf8 "$skill/scripts/analyze.py" "$repo" --base "$base" --head "$head" --focus-pr --out "$out"
python -B -X utf8 "$skill/scripts/analyze.py" "$repo" --base "$base" --head "$head" --focus-pr --verify "$out"
```

`--focus-pr` 需要 `--base`，先在选定范围内完成比较，再缩小展示范围。比较结论、源文件哈希和自动检查保持完整。命令摘要的 `focusPr` 和报告的 `scope.focusPr` 分别列出全部和保留的定义、发现与诊断数。需要继续追查展示范围外的调用时，按 `outside=true` 的目标位置查源码，或去掉该选项另建完整地图。只有确实要减少采集范围时才加 `--include`、`--exclude`。

## 如何读证据

- `direct` 按函数列出补丁命中的定义和可定位的整体移动，业务排在测试前。两侧 `lines` 只收实际删除或增加的行。单纯被上方插入挤到新行号的函数不会计为修改。整文件改名时，定义可标为 `moved`，两侧变更行均可为空。
- `before.params`、`after.params` 对照输入。`branches`、`returns`、`calls` 分别比较条件、结果和调用。看 `removed`、`added` 时同时核对守卫条件。返回值相同，触发条件也可能收窄。`reordered` 记录共同项的次序变化。
- `responses` 仅在提取到 HTTP 响应动作差异时提供。核对原表达式、条件和显式状态码，例如渲染目标变化或 `200` 改为 `409`。设置状态与发送内容分开记录。静态差异无法证明线上响应，一侧失去路由绑定时先查 `gaps`。
- 修改已有函数时，`assignments` 可对照变更行命中的完整赋值、可提取的条件和最近一层 `try` 主体位置。仅在解析器明确标注赋值时提供，目前由 Python 原生解析器支持。结合原始补丁核对语句顺序、异常传播和最终写入。
- `reading` 给出一种简短读法。新版只新增一处可定位的 `if` 差异，两路各自直接返回或经一处有差异依据的动作返回时，按 `condition`、`true`、`false` 的节点 ID 回查新版控制流。条件变化可能让原有语句出现在差异中。阅读提示不判断缺陷或覆盖情况。
- `upstream` 和 `downstream` 只沿已解析调用走一步。`callFile`、`callLine` 指向调用点。`candidates` 单列未直接修改但值得检查的函数。`resolution=target` 有明确静态目标，`resolution=candidate` 仍有歧义。未改动的调用者也可能有新的确定性遗漏，见 `findingLine` 和 `findings.introduced`。
- 已声明或手动指定的入口可以沿已解析调用抵达变更函数时，`entryPaths` 每版最多列 3 个入口，每个给出一条最短静态路径。`hops` 为空表示入口本身被改动。`entryPathsOmitted` 记录其余入口数。逐一核对调用条件，静态连通不证明真实请求能到达。
- `assertions` 的 `basis=call` 表示断言与已解析调用的行号重叠，`changed` 表示测试中改动的断言。若同一测试有改动的断言或参数表，还可能列出调用行之后的第一条相关候选，标为 `same-test`。用 `callLine` 对照调用位置。候选只说明代码位置，需复核是否有数据关联、是否在同一路径执行。
- `before.parameters`、`after.parameters` 和断言的 `parameters` 可展示 Python 的 `@pytest.mark.parametrize` 原始参数表达式及行号。它们与函数形参 `params` 分开。未求值装饰器，也未运行任何测试。间接调用、动态派发和其他参数化方式可能漏掉。不能从断言位置推断覆盖率。
- `findings` 分开记录新增、与本次修改有关的延续问题、静态分析不再报告的问题和难以对照的问题。分别看 `introduced`、`persisting`、`resolved`、`uncertain`。出现 `handling` 时可定位新列出的分支。`resolved` 仍需回归验证。定义消失、候选证据消失、解析受限等情况不能据此确认修复。
- 旧版越层问题消失时，对照 `beforeCoverage` 和 `architecture.coverage`。若把调用方或目标移出规则范围，或经未归层的中间函数转调原目标，检查 `uncertain` 中的 `coverageGap`。该字段指向新版待核对文件。其他不相关的未归层依赖不影响已有证据的修复判定。
- `unmapped` 按版本保留未归属的变更范围。重叠且不能唯一归属的函数、导入、SQL、配置和文档都需要复核。二进制或仅文件属性变更可能没有文本行号。`gaps` 汇总待验证事项。

## 接口与范围

在脚本目录可调用 `pr_context.build_pr_context(before, after, repo=repo)`。输入是同一仓库两份已有分析，须含完整 Git 提交号 `pin`、`functions`、`findings` 和 `diagnostics`。也可将 `git_diff(repo, before["pin"], after["pin"])` 结果作为 `diff=` 参数单独传入。两种调用均返回 `invaria-pr/1`。传入结构化补丁时，调用方负责保证其内容来自所标明的提交。

默认每个函数每类关联项最多展示五条，`omitted` 给出省略数。可用 `limit` 调整。汇总的候选与断言数按实际展示的证据去重。超过 32 MiB 或 25 万行的补丁需缩小比较范围。CLI 可用 `--include` 和 `--exclude` 限定两版收集的源文件，范围外的调用和问题可能不可见。

当 `summary.scopeLimited` 为真时，`files`、`addedLines` 和 `deletedLines` 只统计所选范围。`totalFiles`、`totalAddedLines` 和 `totalDeletedLines` 给出整个 PR 的规模。范围外只计数量，不在报告中列出额外路径或补丁。`unsupportedFiles` 按整个 PR 中未被支持的文件类型计数，包含文档等非源码文件。`binaryFiles` 是 Git 判为二进制的文件数，可能与前者重叠，不计文本行数。

比较器只读取本地 Git 对象。它用临时空裸仓库隔离目标配置和工作区，禁用外部差异程序、文本转换、挂钩、替换对象和缺失对象的网络抓取。按 Git 的零上下文补丁匹配行号，优先取最内层的唯一函数。文件改名依赖 Git 的相似度检测。整体移动仅匹配可确认的同名定义和唯一相同内容块，复杂拆分、重载和改名仍需核实。对外分享前请检查报告内的源码片段、表达式和断言。

## 设计参考

阅读的是 [cursor/plugins 的 pstack 固定版本 ddb8f8d](https://github.com/cursor/plugins/tree/ddb8f8d2a0ba1b73f23431b5f03c80a3dfc6a108/pstack)。[影响分析](https://github.com/cursor/plugins/blob/ddb8f8d2a0ba1b73f23431b5f03c80a3dfc6a108/pstack/skills/blast-radius/SKILL.md) 提醒审查未改动的消费者并说明证据强度。[降低阅读负担](https://github.com/cursor/plugins/blob/ddb8f8d2a0ba1b73f23431b5f03c80a3dfc6a108/pstack/skills/principle-minimize-reader-load/SKILL.md) 启发了只展开一层关联的选择。[按可观察行为测试](https://github.com/cursor/plugins/blob/ddb8f8d2a0ba1b73f23431b5f03c80a3dfc6a108/pstack/skills/principle-test-behavior-not-implementation/SKILL.md) 对应示例中区分入队记录和窗口答复的做法。分析器不依赖该插件。
