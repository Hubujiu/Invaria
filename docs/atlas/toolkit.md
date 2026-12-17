# Invaria 离线阅读工具包

在工具包中打开 [index.html](../../index.html#atlas/scau) 查看 SCAU-Link 的套餐日期，也可以直接查 [Pi 的工具拦截](../../index.html#atlas/pi/batch) 或 [MySQL 分页](../../index.html#atlas/mysql/skip)。先读问题和结果，再看“关键代码”及其上下文。图和源码的来回跳转、搜索和并排对照都可在本地使用。查看 GitHub 原文件需要网络。

- [阅读器指南](reader.md) 说明如何把自己的图和选定的原文打包成一个 HTML。图的数据格式见 [SCAU-Link 示例](../../examples/atlas/scau.flow.json)。
- [跨仓库对照](links.md) 说明如何用 `--links` 连接不同图的代码片段。只在明确提供关联时启用。
- [评测报告](evaluation.md) 记录评审者的判断和取舍。未进行真人可用性测试。[逐题量测](measurements.md) 给出每一段代码的用途、行号和复核方法。统计仅涵盖已标注的问题和路径。
- [并发模型](../../formal/README.md) 单列两次请求、五种策略的有限状态图和代码映射。这里的结论只在写明的假设下成立。
- 独立技能另存为 `invaria-flow.zip`。使用技能无需安装此工具包，使用本包也无需先安装技能。

## 在本地重建

从解压后的 `Invaria-Toolkit/` 目录运行。使用 Node.js 24.2 或更高版本，无需安装 npm 依赖、启动服务或运行目标仓库。

```sh
node scripts/atlas.mjs --check
node scripts/atlas-evaluation.mjs --check
node scripts/atlas-probes.mjs --check
node --test tests/atlas-evaluation.test.mjs tests/atlas-review.test.mjs tests/atlas-links.test.mjs tests/formal.test.mjs
node scripts/build-atlas.mjs output/Invaria-Reader.html
node scripts/build-atlas.mjs output/graphs.html --no-formal
node scripts/atlas-review.mjs --reader output/Invaria-Reader.html --out output/Invaria-Review.html
```

第一份 HTML 带已保存的模型，第二份只含仓库图和代码。最后一个命令生成从评分跳至实际图和源码的单文件评审页。重建或检查评测不需要 Java。如需独立复算数学模型，按[复算说明](../../formal/README.md#单独复算数学模型)准备 Java 和固定版 TLA+ Tools。包内无 JAR。

内置图的“关键代码”先展示决定结果的代码。要核实来源、条件和例外，可继续打开其余片段。推荐顺序取自[评审清单](questions.json)。如果另装了技能，命令行的 `--reading` 适用于自带 `reading` 字段的图，可先用技能中的 `references/example/display.flow.json` 试读。

可选的界面测试需要 Python Playwright 和 Chromium。在工具包目录构建过上面的评审页后运行。

```sh
python -B tests/atlas-browser.py --reader index.html --standalone-only
python -B tests/formal-browser.py --file index.html
python -B tests/atlas-review-browser.py --file output/Invaria-Review.html
```

## 收录范围

每份 `vendor/atlas/*.json` 只保存选定片段、来源、版本、摘要和上游许可信息。阅读器的“来源与范围”可查看这些信息。字体及图标的许可见 [Inter](../../vendor/INTER-LICENSE)、[Noto Sans SC](../../vendor/NOTO-LICENSE) 和 [Lucide](../../vendor/LUCIDE-LICENSE)。分享自建 HTML 前请检查片段、敏感信息及相应许可。
