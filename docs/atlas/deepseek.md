# DeepSeek-V3 · 一条回答结束，整批会停吗？

[功能图](../../examples/atlas/deepseek.flow.json)取自 [DeepSeek-V3 的 Python 参考实现](https://github.com/deepseek-ai/DeepSeek-V3/tree/9b4e9788e4a3a731f7567338ed15d3ec549ce03b/inference)。只使用 [MIT 许可的代码片段](https://github.com/deepseek-ai/DeepSeek-V3/blob/9b4e9788e4a3a731f7567338ed15d3ec549ce03b/LICENSE-CODE)，未使用模型权重、分词器文件或推理结果。片段和许可全文收录于[离线快照](../../vendor/atlas/deepseek.json)。

**一行先结束，整批仍继续计算。** 文件模式下，假设两条回答都还有生成空间。甲先生成结束符，乙还没有。下一步模型仍会看到这两行。打印之前，脚本逐行删除原问题和首个结束符以后的内容，结束符本身也不保留。

| 要核对的问题 | 最短入口 | 看到什么 |
| --- | --- | --- |
| 什么时候提前停止 | [逐行标记与整批判断](https://github.com/deepseek-ai/DeepSeek-V3/blob/9b4e9788e4a3a731f7567338ed15d3ec549ce03b/inference/generate.py#L66-L71) | 原问题中的结束符不参与累计。只有全部完成才提前停。 |
| 甲还会参与计算吗 | [整批位置循环](https://github.com/deepseek-ai/DeepSeek-V3/blob/9b4e9788e4a3a731f7567338ed15d3ec549ce03b/inference/generate.py#L57-L61) | 直接传入所有行的切片，未按完成标志筛掉甲。 |
| 为什么看不到后续内容 | [输出截断](https://github.com/deepseek-ai/DeepSeek-V3/blob/9b4e9788e4a3a731f7567338ed15d3ec549ce03b/inference/generate.py#L73-L78) | 各行先套用新增长度限制，再取首个结束符前的部分。 |
| 终端实际打印什么 | [批量解码和打印](https://github.com/deepseek-ai/DeepSeek-V3/blob/9b4e9788e4a3a731f7567338ed15d3ec549ce03b/inference/generate.py#L150-L154) | 文件分支把返回列表交给分词器解码，再与原问题一一配对。终端的 `Completion:` 行只打印解码结果。 |

入口选择会改变问题。脚本中 [模型预热](https://github.com/deepseek-ai/DeepSeek-V3/blob/9b4e9788e4a3a731f7567338ed15d3ec549ce03b/inference/generate.py#L118)、[交互输入](https://github.com/deepseek-ai/DeepSeek-V3/blob/9b4e9788e4a3a731f7567338ed15d3ec549ce03b/inference/generate.py#L141)和[批量文件](https://github.com/deepseek-ai/DeepSeek-V3/blob/9b4e9788e4a3a731f7567338ed15d3ec549ce03b/inference/generate.py#L146-L154)都调用了同一个函数。只有文件分支一次传入整批问题。问题长度不等时，从最短问题的末尾开始计算，较长问题尚未读完的位置保留原输入。

若要追问词元得分从哪里来，可从模型调用进入 [Transformer.forward](https://github.com/deepseek-ai/DeepSeek-V3/blob/9b4e9788e4a3a731f7567338ed15d3ec549ce03b/inference/model.py#L790-L798)。再沿构造函数找到输出层的具体类型，避免把多个同名的 forward 当成同一个实现。
