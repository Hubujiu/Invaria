# DeepSeek Harness · 一条命令，两种成功

[功能图](../../examples/atlas/harness.flow.json)追踪 [Web 标准预设](https://github.com/deepseek-ai/deepseek-harness/blob/d87fa15ef2c744cab21b4684eb7bd3d882c36a39/packages/bundle/web-app/presets/standard.patch.yml#L74-L81)中的手动压缩。这个预设同时装配了命令插件和 Basic 后端。替换插件后，需要沿新的装配关系重新核对。片段和 MIT 许可全文见[离线快照](../../vendor/atlas/harness.json)。

**命令成功并不保证生成过摘要。** 假设当前会话空闲，只有开头的系统消息和一条提问。即使手动压缩的保留预算为零，最后一条仍先进入保留区。第一条系统消息也不参与替换。命令成功返回“No compactable history yet.”（暂无可压缩历史），没有生成摘要。

1. [命令结果](https://github.com/deepseek-ai/deepseek-harness/blob/d87fa15ef2c744cab21b4684eb7bd3d882c36a39/packages/compaction/command-compact/src/index.ts#L68-L74)有两种成功返回。只有第二种附带摘要事件编号。
2. [Basic 手动入口](https://github.com/deepseek-ai/deepseek-harness/blob/d87fa15ef2c744cab21b4684eb7bd3d882c36a39/packages/compaction/compaction-basic/src/index.ts#L437-L447)直接返回[维护任务](https://github.com/deepseek-ai/deepseek-harness/blob/d87fa15ef2c744cab21b4684eb7bd3d882c36a39/packages/core/agent-loop/src/agent.ts#L201-L222)的结果。维护任务先检查空闲状态，再将回调的结果传给调用方。正常清理不会覆盖返回值。
3. [任务回调](https://github.com/deepseek-ai/deepseek-harness/blob/d87fa15ef2c744cab21b4684eb7bd3d882c36a39/packages/compaction/compaction-basic/src/index.ts#L448-L454)传入当前会话、该会话的词元计量结果和保留预算 0。[选区函数](https://github.com/deepseek-ai/deepseek-harness/blob/d87fa15ef2c744cab21b4684eb7bd3d882c36a39/packages/compaction/compaction-basic/src/region.ts#L118-L130)核对当前消息与计量列表的长度和逐项编号，才能按同一位置读取词元数。
4. [范围选择](https://github.com/deepseek-ai/deepseek-harness/blob/d87fa15ef2c744cab21b4684eb7bd3d882c36a39/packages/compaction/compaction-basic/src/region.ts#L132-L142)先累计末条提问的词元，再比较预算。词元数非负，第一次就达到 0 的门槛。保留区从下标 1 开始，[开头的系统消息](https://github.com/deepseek-ai/deepseek-harness/blob/d87fa15ef2c744cab21b4684eb7bd3d882c36a39/packages/compaction/compaction-basic/src/region.ts#L100-L106)也将可替换区的起点推到 1。两个边界重合，回调将空值交回命令，未进入摘要步骤。

另一个易混点是失败发生的阶段。摘要未缩短输入时，旧对话仍在。若[替换](https://github.com/deepseek-ai/deepseek-harness/blob/d87fa15ef2c744cab21b4684eb7bd3d882c36a39/packages/compaction/compaction-basic/src/region.ts#L512-L515)已完成但[保存失败](https://github.com/deepseek-ai/deepseek-harness/blob/d87fa15ef2c744cab21b4684eb7bd3d882c36a39/packages/compaction/compaction-basic/src/region.ts#L254-L273)，当前会话已发生变化。两者都返回错误，恢复方式不同。图只解释选定的静态路径，未运行模型或存储服务。
