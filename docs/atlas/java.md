# Google Java Format · 列出文件，检查就会失败吗？

**只用 `--dry-run`，即使列出了文件，检查也可以返回 0。** 工具会计算格式化后的候选文本，原文件保持不变。加上 `--set-exit-if-changed` 后，内容差异才会使检查返回 1。

[打开业务图](../../index.html#atlas/java/policy) · [可编辑图](../../examples/atlas/java.flow.json) · [源码摘录和许可](../../vendor/atlas/java.json) · [上游 v1.24.0](https://github.com/google/google-java-format/tree/fe9abad423097aebcc1f2a3c8815a746f253f452)

假定输入是一个 `A.java`，选项放在文件名前，标准输出和任务收尾正常。下面列出五个独立的静态推演。

| 情形 | 标准输出 | 退出码 | 原文件 |
| --- | --- | ---: | --- |
| 只检查，内容会变化 | `A.java` 加换行 | 0 | 不写回 |
| 只检查并开启差异退出，内容会变化 | `A.java` 加换行 | 1 | 不写回 |
| 检查时发现内容已符合要求 | 无 | 0 | 不写回 |
| 读取或格式化失败 | 无，错误流有诊断 | 1 | 不写回 |
| 同时要求检查和原地写回，例如 `--dry-run -i A.java` | 无，错误流提示用法冲突 | 2 | 读文件前即拒绝 |

因此退出码 1 不能区分格式差异与处理失败。还应看路径输出、错误流和已启用的选项。若最后的[任务收尾](https://github.com/google/google-java-format/blob/fe9abad423097aebcc1f2a3c8815a746f253f452/core/src/main/java/com/google/googlejavaformat/java/Main.java#L205-L209)失败，即使已经输出路径也会返回 1。

## 先核对最有用的几行

1. [差异退出条件](https://github.com/google/google-java-format/blob/fe9abad423097aebcc1f2a3c8815a746f253f452/core/src/main/java/com/google/googlejavaformat/java/Main.java#L182-L185)同时要求内容变化和差异退出选项。[自定义的 changed 方法](https://github.com/google/google-java-format/blob/fe9abad423097aebcc1f2a3c8815a746f253f452/core/src/main/java/com/google/googlejavaformat/java/FormatFileCallable.java#L39-L41)比较两个字符串。这两段共 7 行，只回答“什么差异能改变通过标记”。
2. 核对两个开关的[解析](https://github.com/google/google-java-format/blob/fe9abad423097aebcc1f2a3c8815a746f253f452/core/src/main/java/com/google/googlejavaformat/java/CommandLineOptionsParser.java#L117-L123)和[默认值](https://github.com/google/google-java-format/blob/fe9abad423097aebcc1f2a3c8815a746f253f452/core/src/main/java/com/google/googlejavaformat/java/CommandLineOptions.java#L194-L195)。更换参数位置会影响解析。[遇到第一个普通文件名](https://github.com/google/google-java-format/blob/fe9abad423097aebcc1f2a3c8815a746f253f452/core/src/main/java/com/google/googlejavaformat/java/CommandLineOptionsParser.java#L45-L51)后，后面的参数都被当成文件名。
3. [冲突校验](https://github.com/google/google-java-format/blob/fe9abad423097aebcc1f2a3c8815a746f253f452/core/src/main/java/com/google/googlejavaformat/java/Main.java#L278-L281)排除了同时写回的情况。[输出分支](https://github.com/google/google-java-format/blob/fe9abad423097aebcc1f2a3c8815a746f253f452/core/src/main/java/com/google/googlejavaformat/java/Main.java#L173-L203)把实际写文件、列出路径和输出格式化正文分开。处理开始时[默认通过](https://github.com/google/google-java-format/blob/fe9abad423097aebcc1f2a3c8815a746f253f452/core/src/main/java/com/google/googlejavaformat/java/Main.java#L138)，结束时再从通过标记得到返回值。
4. 需要确认能否直接把方法返回值当成进程退出码时，从 `code` 经 `route → invoke → writers → cli` 反查。共 20 行，包含返回值本身。核对[文件分支](https://github.com/google/google-java-format/blob/fe9abad423097aebcc1f2a3c8815a746f253f452/core/src/main/java/com/google/googlejavaformat/java/Main.java#L125-L130)和[三个同名入口](https://github.com/google/google-java-format/blob/fe9abad423097aebcc1f2a3c8815a746f253f452/core/src/main/java/com/google/googlejavaformat/java/Main.java#L69-L100)。从其他工具调用某个重载时，外层未必会执行 `System.exit`。

## Java 索引能确认什么

在固定版本上，索引按接收者声明和参数个数，为 `Main.java` 第 182 行的 `result.changed()` 找到一个候选。再查第 174 行，循环项声明为 `FormatFileCallable.Result`，与第 39 行声明的实现相符。第 183 行的 `parameters.setExitIfChanged()` 读布尔值，解析器中的同名方法接收一个参数并写入构造器，两处不能混用。

查 `Main.main` 会得到第 69、78、88 行三个重载。即使指定第 69 行入口，工具对第 70 行仍报告两个四参数候选。这里要查实参类型。标准输出和标准错误是 `PrintStream`，匹配第 78 行。第 79、80 行包装为 `PrintWriter`，随后匹配第 88 行，才会调用 `formatter.format(args)`。这段顺序由人工结合 Java 标准库类型和源码确认。

一次扫描纳入 81 个 Java 文件和 1 个 Python 文件。50 条告警中，48 条涉及局部类、匿名类或 lambda 的隔离，2 条涉及 Unicode 转义导致跳过文件。图引用的五份 Java 源文件没有这些告警。任务调度按标准库 `ExecutorCompletionService` 的契约理解。结果类由 AutoValue 生成，未检出其具体生成代码。这里没有分析某段 Java 输入究竟会被怎样重新排版。

## 复核方式

在项目根目录使用随附技能。独立安装时将 `S` 改为技能的脚本目录。以下三条查询只需本地摘录。

```sh
S=skills/invaria-flow/scripts
G=examples/atlas/java.flow.json
V=vendor/atlas/java.json
python -B "$S/context.py" "$G" --snapshot "$V" --node policy --to sameText --lines 7
python -B "$S/context.py" "$G" --snapshot "$V" --ref sameText --reverse --to status --lines 7
python -B "$S/context.py" "$G" --snapshot "$V" --ref code --to cli --lines 20
```

若已有上述版本的完整 Git 检出，将 `R` 改为仓库根目录，`I` 改为仓库外新的索引目录。随后核对三个重载、候选调用、九处方法声明、图和原始摘录。

```sh
R=/path/to/google-java-format
I=output/google-java-format-index
python -B "$S/scan.py" "$R" --out "$I" --jobs 1
python -B "$S/lookup.py" "$I" com.google.googlejavaformat.java.Main.formatFiles --depth 1
python -B "$S/lookup.py" "$I" com.google.googlejavaformat.java.Main.main --depth 1
python -B "$S/lookup.py" "$I" 'core/src/main/java/com/google/googlejavaformat/java/Main.java#69.22:Main.main' --depth 2
python -B "$S/check_graph.py" "$G" --repo "$R" --index "$I"
node scripts/atlas.mjs --check java "$R"
```

选段来自 Google Java Format，Copyright 2015、2016 Google Inc.。Java 代码按 [Apache License 2.0](https://github.com/google/google-java-format/blob/fe9abad423097aebcc1f2a3c8815a746f253f452/LICENSE) 许可。仅查阅固定版本的源码和[既有测试预期](https://github.com/google/google-java-format/blob/fe9abad423097aebcc1f2a3c8815a746f253f452/core/src/test/java/com/google/googlejavaformat/java/MainTest.java#L472-L496)，未执行目标项目或测试。
