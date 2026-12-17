# Tree-sitter 迁移与复测

打开[库存预留](../atlas.html?project=stock#flow?f=Stock.java%3A%3AStock.reserve)，可以看到 `Stock.reserve` 持有当前实例的监视器。切换到 `Checkout.submit`，第 13 行的调用会进入这个方法，但整个结算循环没有获得这把锁。[七语言取号](../atlas.html?project=languages) 则用同一种分流缺口对照不同语言。红色虚线表示需要复核的缺口，不能据此断定运行时一定发生错误。

## 哪些判断交给了语法树

七种语言的通用模式已经使用 Tree-sitter。此次替换了 Java 的手写分词、括号配对、声明和调用识别，并把通用模式里一批根据源码片段推测的导入、接收者、类型参数和条件操作改为读取语法节点。

1. [语法层](../skills/invaria-flow/scripts/syntax_tree.py) 从可信解释器加载固定版本的语言包，复用不可变的语法对象，给每次解析创建独立的解析器。节点范围相对原文件的 UTF-8 字节，外部展示从第 1 行起算。
2. [通用提取](../skills/invaria-flow/scripts/facts_universal.py) 和 [Java 声明索引](../skills/invaria-flow/scripts/java_index.py) 在同一次 Java 分析中共用一棵树。即使同一行定义两个重载，也按方法的起止字节匹配同步边界。
3. [调用定位](../skills/invaria-flow/scripts/facts_universal_links.py) 另查导入、作用域、别名和遮蔽。语法只能说明这里写了什么。遇到动态分派或多个合理目标，图纸可以只列候选或保留未决。
4. [PR 配对](../skills/invaria-flow/scripts/pr_context.py) 结合文件、限定名、声明种类和参数类型。签名有歧义时保留两侧证据。给手工业务图提供索引时，至少一处节点引用须落在所声明的方法内。

Python 标准库 AST、TypeScript 编译器、Go 原生分析和 GraphQL SDL 专用解析器继续保留。分支合流、异常传播、框架事务是否生效等问题需要额外的语言或框架证据。源码含语法错误时请检查诊断，能恢复局部结构不代表已完整覆盖。

## 固定样本的结果

### 与独立解析器核对

选用 [Spring Petclinic 的 owner 包](https://github.com/spring-projects/spring-petclinic/tree/3be767b4d6ebde5e331302c546d31a3e6884737c/src/main/java/org/springframework/samples/petclinic/owner) 7 个文件和库存 3 个文件。参考工具用 OpenJDK 21 的 `JavacTask.parse`，关闭注解处理和目标类路径。只解析源码，未执行项目。按所属方法、种类、名称、实参数量和起止行核对重复调用。字段初始化中的 3 个调用和 lambda 里的 7 个调用单列，避免归入外层方法。

| 核对项 | 旧声明索引 | 新声明索引 |
| --- | ---: | ---: |
| 类型 | 11/11 | 11/11 |
| 方法及构造器声明 | 58/58 | 58/58 |
| 含调用种类的位置 | 170/178 | 178/178 |

差异集中在 [Owner.java 第 161 至 168 行](https://github.com/spring-projects/spring-petclinic/blob/3be767b4d6ebde5e331302c546d31a3e6884737c/src/main/java/org/springframework/samples/petclinic/owner/Owner.java#L161-L168)。旧分析把 `new ToStringCreator(this)` 后面连续的 8 个方法调用也算成构造调用。新索引识别出 12 处真实构造调用。以上只核对静态语法，未验证运行时调用目标。

在同一份 `Owner.java` 的既有重载前插入 4 行 `getPet(long requestId)`，旧图误报了既有方法修改、调用和返回值被删。新图的两条 Java 路径均只报告 1 个新增方法，另外保留 1 处未映射到唯一函数的变更。两条路径共用语法层，不能当作两份独立证据。

[重载反例](../tests/java-resolution.test.mjs)也检查了不完整的源码。一个 `reserve(int)` 方法体少了右括号，旁边有带锁的 `reserve(String)`。仅恢复后者会让 `reserve(2)` 看起来只有一个目标。现在保留损坏声明的可用信息，避免把这次调用连到一个看似确定的带锁方法。碰到可变参数时，同样保留所有满足实参数量的候选。

### 看一次实际登记流程

用上面固定的 Petclinic 版本，在 Invaria 根目录执行以下命令。安装步骤见[语法包](../skills/invaria-flow/references/universal.md)。选择的 7 份源码只是 `owner` 包的一个子集。[中文译名](../examples/petclinic-owner.labels.json)和方法内容绑定。对别的提交先复核译名。

```sh
owner=/path/to/spring-petclinic/src/main/java/org/springframework/samples/petclinic/owner
output/universal/venv/bin/python -B -X utf8 skills/invaria-flow/scripts/analyze.py "$owner" \
  --include Owner.java --include OwnerController.java --include OwnerRepository.java \
  --include Pet.java --include PetController.java --include PetType.java --include Visit.java \
  --engine auto --context 1 --title 'Spring Petclinic · 主人与宠物（owner 包）' \
  --labels examples/petclinic-owner.labels.json \
  --entry OwnerController.java::OwnerController.processFindForm \
  --entry OwnerController.java::OwnerController.processCreationForm \
  --entry OwnerController.java::OwnerController.processUpdateOwnerForm \
  --entry PetController.java::PetController.processCreationForm \
  --entry PetController.java::PetController.processUpdateForm \
  --entry Owner.java::Owner.addPet \
  --entry Owner.java::Owner.addVisit \
  --out output/petclinic
```

打开 `output/petclinic/index.html`，在“登记新宠物”中看两层重名处理。第 111 行先核对主人名下的已有宠物。第 124 行进入保存流程，第 128 行处理数据完整性异常。异常消息含重名约束标记时返回表单，其他情况继续抛出。点“按姓氏查找宠物主人”可对照页码越界、没有匹配、单条命中和多条命中。

自动图列出 52 个函数和回调。原本缺图的两个登记与编辑方法现在有带限制的流程图。与前文 50 个声明的口径不同，控制流视图包含 4 个回调，省去 2 个没有正文的声明。候选虚线从 `try` 入口连到 `catch`，不指定哪条语句会抛出异常。两个图都保留诊断，严格模式仍会告警。复核时将上面命令的 `--out` 换成 `--verify`。

### 盲样与回归

[五份额外的 Java 源码](../tests/java-blind.test.mjs)在实现前固定预期。旧索引完整通过 1 份，首次替换通过 4 份。修复模式变量遮蔽范围后，5 份全部通过。下表最后一列为修复后的回归结果。

| 观察项 | 旧版 | 修复后 |
| --- | ---: | ---: |
| 声明 | 10/13 | 13/13 |
| 调用与接收者、参数个数 | 14/20 | 20/20 |
| 每个调用所在的保护范围 | 13/20 | 20/20 |
| 原子操作 | 2/5 | 5/5 |
| 同步范围 | 4/5 | 5/5 |
| 事务声明 | 3/4 | 4/4 |

[跨语言样本](../tests/tree-sitter-cross.test.mjs)覆盖 Python、JavaScript、TypeScript、Go、Java、Rust 和 C#。119 个具名声明、70 个直接调用、42 个预期缺口、28 个完整分流和 7 个遮蔽对照均通过。另选 7 个限定名或泛型调用，旧版唯一定位 2 个，首轮盲测 4 个，看到样本并修正后 7 个。另加的 14 个反例均未误连。样本量有限，这些数字不能推算任意项目的正确率。

另取 6 个 JS、TS 和 Go 反例，连同 4 个普通调用测试定位。原版未误连，也没定位到 4 个普通调用。初次改动定位到 4 个普通调用，却把重新赋值的导出、异常捕获参数和闭包捕获的两个同名参数误连。补上[词法作用域与重绑定检查](../tests/universal-cst.test.mjs)后，4 个普通调用仍定位正确，6 个反例均未产生确定的边。

再用[接口复测中的 7 个开源项目](interface-benchmark.md)做兼容性对照。选中的 26 份 Python、JavaScript 和 Go 源码共 100 个函数、515 个调用位置。通用模式在迁移前后给出同样的 23 个唯一目标位置，其余位置包括外部调用和未决调用。这项比较只说明这些文件没有出现新增、丢失或改指的唯一边。

## 时间与依赖取舍

同一台 Linux 机器使用 Python 3.12.14，对上述 10 个 Java 文件交错测量 12 轮。新进程计时包括启动、源码读取、导入和首次扫描。热扫描对内存文本预热两轮后重复 9 次取中位数，再取 12 轮中位数。这里不含跨文件解析和渲染。

| 版本 | 新进程 | 热扫描 |
| --- | ---: | ---: |
| 旧手写扫描 | 58.7 ms | 11.4 ms |
| Tree-sitter，每次初始化语法 | 105.2 ms | 32.3 ms |
| Tree-sitter，复用语法对象 | 111.6 ms | 23.2 ms |

两版 Tree-sitter 的逐文件结果相同。采用复用语法对象的版本，热扫描在 12 轮中有 11 轮更快，耗时仍约为旧手写版的 2 倍。新进程时间受机器负载影响较大，未观察到稳定的启动收益。4 线程验证了 100 个独立解析器的结果一致。版本清单、安装包元数据和解析实现纳入相应的版本或指纹校验。

## 复查

先按[安装说明](../skills/invaria-flow/references/universal.md)准备固定版本的语法包。新扫描 Java 至少需要 `tree-sitter` 和 `tree-sitter-java`。依赖缺失时，混合项目在自动模式可能跳过 Java 并记录诊断。单独分析 Java 会给出安装提示。纯 Python 项目仍可只用标准库。已有索引可以离线核验，迁移后应从源码重新生成。

```sh
node --test tests/syntax-tree.test.mjs tests/java-cst.test.mjs tests/java-adapter.test.mjs tests/java-blind.test.mjs tests/java-resolution.test.mjs tests/universal-cst.test.mjs tests/tree-sitter-cross.test.mjs
node tests/java-reference.acceptance.mjs
node tests/java-guards.browser.mjs atlas.html
```

验收脚本会核对库存文件的 Git 对象摘要，有固定版本的 Petclinic 副本时，可用 `node tests/java-reference.acceptance.mjs /path/to/spring-petclinic` 核对全部 10 个文件。回放无需 JDK。要重新运行[独立参考解析器](../tests/JavaSyntaxReference.java)，额外设置环境变量 `INVARIA_TEST_JAVA` 指向 JDK 21 的 `java` 可执行文件绝对路径。浏览器检查另需 Playwright 和 Chromium，覆盖桌面、窄屏、两处同步范围、两处无锁对照以及四张重载变更卡片。
