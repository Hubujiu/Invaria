# 口袋图书馆

直接打开[离线全景](index.html#links)。点击左侧的“借书”进入[业务流程](index.html#flow/borrow)，点卡片空白处高亮相关模块，点连线查看操作与源码。右上角可以回到项目全景，也能切到[功能分布表](index.html#matrix)或查看[文件差异](index.html#changes/borrow)。

本例展示人工核对后的业务语义。分析新仓库优先使用 [analyze.py](../../skills/invaria-flow/scripts/analyze.py)。需要核对关键分支和运行证据时，再参考[业务精读说明](../../skills/invaria-flow/references/project.md)。

也可直接打开[自动图中的借书流程](../../atlas.html?project=library#flow?f=desk.py%3A%3Aborrow)。点开 8 个场景中的任意一个，对照准备条件、输入、回复与提交后的数据。还书、查询、候补转借分别有 4、2、3 个场景。自动图只展示已核对的实验记录，本轮静态分析不会重跑实验。

| 功能 | 适合追踪的情况 | 可编辑图 | Mermaid |
| --- | --- | --- | --- |
| 借书 | [借完后排队](index.html#flow/borrow/waiting/full/5)、[借出登记失败](index.html#flow/borrow/failed/rollback/5)、[写入超时](index.html#flow/borrow/busy/busy/1) | [JSON](borrow.flow.json) | [图](borrow.mmd) |
| 还书 | [有候补时转借](index.html#flow/giveBack/transferred/next/3)、[转借失败时回滚](index.html#flow/giveBack/failed/rollback/3) | [JSON](giveBack.flow.json) | [图](giveBack.mmd) |
| 查借阅 | [只查本人的单据](index.html#flow/mine/result/read/2) | [JSON](mine.flow.json) | [图](mine.mmd) |
| 候补转借 | [按书名和单号选队首](index.html#flow/handoff/assigned/next/3) | [JSON](handoff.flow.json) | [图](handoff.mmd) |

[项目文件](project.json)声明 4 项功能、4 个模块和 13 处功能与模块的关联。四张图共 29 个节点、26 条有向边。[17 次实测](receipts.json)包括 8 次借书、4 次还书、2 次查询，以及从还书入口另外发起的 3 次候补转借。每次请求都从独立 SQLite 新库开始，通过另一连接核对持久状态。通过触发器强制拒绝写入的场景和另一连接占用写事务的场景在回执中单独说明。

借出失败和候补失败都返回 `NOT_SAVED`，前者还要恢复本次已扣的可借册数。转借失败则把完整性异常交给调用者，原来的借阅和候补单都保留。候补转借的事务由还书入口提供。跟踪事件按 Python 的实际行号记录，例如 `with db` 退出时的 `return` 事件可能指向上下文管理器所在行。节点还列出对应返回表达式。

## 复现

需要 Git、Python 3.12 与支持 `UPDATE ... RETURNING` 的 SQLite。以下命令在 Invaria 仓库根目录执行。已还原的目录可复用，跳过对应的克隆或建索引命令。

```sh
git clone vendor/pocket-library.bundle output/pocket-library
python3 -B -X utf8 skills/invaria-flow/scripts/scan.py output/pocket-library --out output/library-index --jobs 1
python3 -B -X utf8 skills/invaria-flow/scripts/project_map.py examples/pocket-library/project.json --repo output/pocket-library --index output/library-index --receipts examples/pocket-library/receipts.json --context 3 --changes --verify-html examples/pocket-library/index.html
```

改用 `--html output/library.html` 创建新的离线图，输出文件须不存在。若要导出单个流程的 Mermaid，可以运行以下命令。

```sh
python3 -B -X utf8 skills/invaria-flow/scripts/check_graph.py examples/pocket-library/borrow.flow.json --repo output/pocket-library --index output/library-index --mermaid output/library-borrow.mmd
```

要把同一批记录附到自动图，克隆示例后运行下列命令，无需先运行 `scan.py`。产物在 `output/library-atlas/index.html`。将 `--out` 换成 `--verify` 可复核已生成的目录。

```sh
python3 -B -X utf8 skills/invaria-flow/scripts/analyze.py output/pocket-library --base HEAD~1 --head HEAD --labels examples/pocket-library/atlas.labels.json --observations examples/pocket-library/project.json examples/pocket-library/receipts.json --out output/library-atlas
```

## 独立核对实验

[回放脚本](replay.py)仅从本地 Git 对象读取固定提交的五个示例文件，数据库只建在临时目录。以下命令重新执行请求并比较记录。Node.js 24 的测试还会从[随附 Git bundle](../../vendor/pocket-library.bundle)独立还原两版源码。

```sh
python3 -I -B -X utf8 examples/pocket-library/replay.py --repo output/pocket-library --out output/library-replayed.json
git diff --no-index examples/pocket-library/receipts.json output/library-replayed.json
node --test tests/project-map.test.mjs tests/project-receipts.test.mjs
```

| 版本 | 本次独立单测 | 借完时的行为 |
| --- | ---: | --- |
| `6168b3424874da4384fb028c61ede97bfc08fb27` | 7 / 7 通过 | 返回 `UNAVAILABLE`，不建单。 |
| `09f17b1c797bf67c61ca1bfde7a254a1d40fa4cf` | 10 / 10 通过 | 建立 `WAITING` 候补单，归还后可转借。 |

两版都从空库起步，没有覆盖旧数据库升级。样例从已确认的读者身份开始，不覆盖登录、网络接口、借期或罚金。

可选的浏览器检查需要本机 Playwright 与 Chromium。运行 `node tests/library.browser.mjs` 可检查离线样例。设置环境变量 `INVARIA_LIBRARY_BROWSER=1` 后运行 `node --test tests/project-map.test.mjs` 还会检查没有详细流程的全景、重复步骤和未被场景覆盖的出口。可用 `INVARIA_TEST_CHROMIUM` 指定浏览器可执行文件。
