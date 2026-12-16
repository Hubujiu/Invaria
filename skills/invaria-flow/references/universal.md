# 用 Tree-sitter 复核跨语言分支

当项目混用语言，或想用第二种解析器复核遗漏时，给 [analyze.py](../scripts/analyze.py) 加上 `--engine universal`。解析器只读取选中快照里的源码和 Go 模块声明。它不会运行目标的脚本、测试、构建、导入或安装钩子。

## 准备与复现

下面的命令从 Invaria 项目根目录执行。独立安装 Skill 时，将 `skills/invaria-flow` 换成安装路径，把示例目录换成待分析目录。使用 CPython 3.12，在可信目录中创建隔离环境。

```sh
python3.12 -m venv output/universal/venv
output/universal/venv/bin/python -m pip --isolated install -r skills/invaria-flow/requirements-universal.txt
output/universal/venv/bin/python -B -X utf8 skills/invaria-flow/scripts/analyze.py examples/rough-polyglot --engine universal --out output/seven
output/universal/venv/bin/python -B -X utf8 skills/invaria-flow/scripts/analyze.py examples/rough-polyglot --engine universal --verify output/seven
```

Windows 可用 `py -3.12` 创建环境，将 `bin/python` 换成 `Scripts/python.exe`。安装时只接受[依赖清单](../requirements-universal.txt)锁定版本和 SHA-256 的官方二进制包。已有可信文件缓存时可给安装命令加 `--no-index --find-links <本地目录>`。分析、复核和回归测试不联网。缺失语法包或版本不符时，显式通用模式会失败。自动模式可能改用其他解析器或跳过该语言，核对结果中的 `engines`、`skipped` 与 `diagnostics`。

打开 `output/seven/index.html`。七个取号终端各有一个 `submit` 或 `Submit`，柜台满员时都漏掉了 `WAITING`。相邻的 `complete` 或 `Complete` 提供完整枚举或兜底。示例共 21 个函数、7 个缺口候选。查看每一处的 `callLine`、分流行 `line` 和返回出处 `related`。更换语法版本、源码或翻译后重新分析和核验。

## 从语法到业务图

[解析层](../scripts/syntax_tree.py) 根据文件类型选择已安装且版本匹配的语法包。它接收同一文件的 UTF-8 字节，保留节点的字节区间、命名字段和语法错误。外部图纸使用从 1 开始的行号。源文件里的变量名、类型名和注释都不能决定要加载哪个 Python 包。

- [声明和调用](../scripts/facts_universal.py) 从树节点提取导入、接收者、类型参数和值参数。注释、字符串内容和嵌套回调各有独立边界。
- [调用解析](../scripts/facts_universal_links.py) 在已选文件内核对作用域、导入与同名定义。语法上的一次调用可以有多个候选或没有可定位的目标。
- Java 的 [声明索引](../scripts/java_index.py) 复用同一棵树。方法与构造器用精确的起止字节区间关联锁和事务声明。类级注解、局部同步块和方法级监视器各自附带源码行。语法损坏时先检查诊断，未恢复的代码不能当作完整覆盖。

### 对照 Java 的两个入口

```sh
output/universal/venv/bin/python -B -X utf8 skills/invaria-flow/scripts/analyze.py examples/stock-java --out output/stock
output/universal/venv/bin/python -B -X utf8 skills/invaria-flow/scripts/scan.py examples/stock-java --out output/stock-index
```

打开 `output/stock/index.html` 搜索 `Stock.reserve`，对照 `Stock.java` 第 16 至 22 行。该方法在进入时获取当前实例的监视器。第 24 至 26 行的余量查询与它共享同一实例时才会竞争相同的监视器。调用者 `Checkout.submit` 的整个循环没有自动获得这把锁。另一条命令生成可由 [lookup.py](../scripts/lookup.py) 查询的完整声明索引。

在 `--engine auto` 和 `--engine universal` 下还可查 Java 控制流。兼容已有脚本的 `--engine native` 仅列 Java 声明与候选，清单仍记录 Tree-sitter 版本。语法包缺失时不会静默切回手写解析。选中多种语言时检查 `skipped` 和 `diagnostics`。迁移旧索引时从源码重建，并用原命令将 `--out` 换成 `--verify` 复核分析报告。

## 支持范围

| 语法 | 可查的证据 |
| --- | --- |
| Python | 函数、类方法、导入别名、条件表达式、简单 `match`、显式抛出与断言 |
| JavaScript、TypeScript | 含 JSX、TSX、ESM 和常见脚本后缀，支持部分相对导入、箭头函数、短路条件、独立回调与 `switch` |
| Go | 包内调用、用快照里的 `go.mod` 解析直接跨包导入、表达式分流、部分丢弃的单一 `error` 返回 |
| Java | 类与方法、构造器、同步与事务声明、增强 `for` 的直接类型、两种 `switch` 及部分 `try/catch` |
| Rust | 函数、`impl`、尾表达式、简单 `match`、显式 `return` 与部分断言宏 |
| C# | 方法、表达式体、条件表达式、`switch` 语句和表达式 |

[语法提取](../scripts/facts_universal.py)及[引用解析](../scripts/facts_universal_links.py)按语言生成语句和调用证据。JavaScript、TypeScript、Go 的[原生解析器](native-facts.md)与本路线共用[控制流与缺口判定](../scripts/facts_native.py)。比较两条路线有助于发现语法或绑定差异，不能将共同算法的结论当成两份独立证明。

通用路线的遗漏一律标为 `candidate`。仅在能唯一关联直接调用、枚举有限返回值、识别末尾分流且没有兜底时检查缺口。固定字面实参可缩小简单形参比较和分流的可达结果。一般表达式求值、运行时派发、隐式异常和业务约定需要另查。控制流图覆盖可识别的正常跳转。部分异常捕获、资源清理、装饰器、生成器、条件模式和延迟调用会降级为语句证据。重载和动态接收者可能只有候选。匿名回调独立列出，调用时机待核。Java 图纸保留方法内的保护证据。需要反查实体字段与调用候选时，再查 [scan.py](../scripts/scan.py) 的声明索引。

### 如何读异常候选

当一个 Java 方法只有一段普通 `try`，其中是顺序调用，且唯一的单类型 `catch` 明确以 `return` 或 `throw` 结束时，可以展示一条从 `try` 入口到处理器的虚线。它汇总了可能的异常路径。不能从这条线判断究竟哪一步抛出了异常、之前的写入是否生效或异常是否匹配。遇到资源清理、嵌套处理器等复杂情况，查看语句和诊断。

这类图有 `cfg.visualOnly` 标记，异常边的 `confidence` 为 `candidate`。程序保留诊断，严格模式会提示复核。不能把这样的函数当成调用方或被调用方去判定返回值遗漏。确定的跨层调用仍按项目自己的架构规则检查。

## 查表分流

Python、JavaScript、TypeScript 共用[映射表检查](../scripts/facts_dispatch.py)。它检查函数末尾的直接查表返回，例如 `return labels[status]`。键来自能绑定到声明的调用，表来自局部或内联字面量，返回集合只比较已知字符串。记录中的 `callLine`、`tableLine`、`line` 和 `related` 分别指向调用、建表、读取和返回值出处。固定实参能收窄时只核对该次调用的可达值。

Python 字典下标缺键会引发 `KeyError`，后接 `or` 也拦不住。普通 JS 对象缺少属性通常得到 `undefined`，内建原型属性另行排除。Python 的 `get(key, default)`、JS 的 `??` 和 `||` 视为显式兜底。只有 `get(key)`、表有别名、键由运行时给出或更新内容未知时，遗漏最多列为候选。遇到捕获异常、前置分支、改写键变量或外部配置表就放弃这项判定。即使原生路线可证明某个返回值在表中缺键，是否需要拦截或允许空值仍由业务约定决定。

## 一次独立回归的边界

另用一段 TypeScript 发运代码复核。负数抛异常，外单进海关，本地超过 12 件走货运，其余走包裹。首轮盲测三条路线都定位了动态分流与固定 25 件时落空的 `FREIGHT`，漏掉了 `labels[lane]` 的货运键，共命中 2/3。在 12 件和负数输入上均无误报。两个同名 `emit` 保留双候选，捕获异常的函数没有生成普通控制流图。

加入查表检查后，在相同源码上复测均为 3/3。新增命中指向第 42 行调用、第 43 行建表、第 44 行查表和第 4 行返回。另以有效期分档代码回归三种语言的默认值、动态更新、别名和固定实参。这些结果单独记录，不计入七语言样本的分数。
