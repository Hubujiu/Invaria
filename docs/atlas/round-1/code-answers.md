# 八题独立作答

## 1. 余额与到期日

**按题给资费和固定周期计算，2449 分对应 2026-12-01，2450 分对应 2027-01-01。** 这两个日期是传给 `forecast_date` 的日期。仅凭片段无法确定最终返回值是否原样保留它们。

`src/desktop/package_detail.cpp:173–180,197–201` 先做整数除法。若 `package_fee(info)` 取题给的 2450 分，能续的完整期数分别为 0 和 1。有效周期按首尾都计入的方式核对天数，续期从本期末日加 0 或 31 天，没有额外再加一天。两种结果都在年份上限以内。题设已给出有效周期和末日。

缺少 `package_fee` 的取值实现、180 行与 197 行之间无月费时的完整控制流，以及 `forecast_date` 的转换实现。上述计算以无月费时进入所示固定周期分支为前提。

## 2. 记录页的分子和分母

**左边为 500。右边是事件的 `matching_count`，仅凭片段无法确定它统计的是哪组记录。** 若它在筛选后、限制展示条数前计数，才会显示 `500 / 700 条`。这段代码没有给出排除 900 或 500 的计数依据。

`src/nsh/src/pages.rs:1853–1854` 显示 `rows.len()` 和 `total`。`src/nsh/src/lib.rs:350–352` 及 `src/nsh/src/backend.rs:319–320` 说明成功结果中的第二项来自 `event.matching_count`。`src/nsh/host.cpp:166–171` 分别传递列表长度和 `event.logs.matching_count`。题设给出了展示行数和回调正确性，缺少的是构造 `event.logs` 时设置 `matching_count` 的代码，尤其是它与筛选和截取的先后关系。

## 3. 补绑后是否补做重连

**同一个定时器保留首次检查的状态时，当天不会补做。** 首次到点已经记下当天，尽管当时没有账号，实际重连没有发生。

`src/nsh/host.cpp:235–240` 中，非加载状态下，C++ 的 `&&` 从左到右短路求值，先调用 `due`，再查账号。`src/desktop/platform.cpp:170–172` 显示 `due` 在返回真之前就把 `day` 写入 `last_run_`。账号为空只会阻止后续调用。当天再查时，`day <= last_run_` 成立，`due` 返回假。

片段没有展示补绑处理是否重建或重置 `reconnect`。同一进程本身不能排除这种情况。若要断言补绑后的实际行为，还需确认这项状态一直保留。

## 4. 并行工具执行后是否再请求模型

**按所示并行分支和循环继续执行，会再发起一次模型请求。** 片段能确定并行分支的 `terminate` 为假，尚不能独立证明外层一定使用了这个结果并走到请求处。

`packages/agent/src/agent-loop.ts:690–692,656–659` 要求回执非空且每一项的 `terminate` 都严格等于 `true`。第二项不满足，第一项被拦截并要求终止也不能使整批终止。若此结果原样返回，276–281 行令 `hasMoreToolCalls = true`，192 行的循环条件即使没有待处理消息也成立。251 行调用 `streamAssistantResponse`，412–417 行调用传入模型的 `streamFunction`。

缺少 `executeToolCalls` 根据模式调用 `executeToolCallsParallel` 并回传结果的实现，以及 281 行之后回到循环头、下一轮到达 251 行之间的完整控制流。若中途另有正常退出条件，是否实际发起请求无法唯一确定。

## 5. 只有系统消息和一条提问时执行 /compact

**按这两条消息依次构成待处理节点的情况，命令成功回应 `No compactable history yet.`，不生成摘要。** 即使保留词元数指定为 0，倒序循环也会先处理最后一条消息。

- `packages/compaction/compaction-basic/src/index.ts:448–454` 传入的 `retainTokens` 为 0。若范围为 `null`，直接返回 `null`，不会调用 `compactSurfaceRegion`。
- `packages/compaction/compaction-basic/src/region.ts:104–105,132–142` 中，首节点若指向系统消息，则 `firstIdx = 1`。两个计量节点的末项索引为 1。先累加其非负词元数并令 `keepFromIdx = 1`，再判断累计值已达到 0，立即退出。两个索引相等，范围为 `null`。
- `packages/compaction/command-compact/src/index.ts:68–69` 将 `null` 映射为上述成功文本。

缺少 `region.ts:123–131` 中节点列表的构造，无法仅凭计量结果确认 `surfaceNodes[0]` 和 `pricedNodes` 的具体映射。命令到 Basic 后端的分派按题设采用，片段也没有展示外层如何传回内部的 `null`。若这些映射或返回路径不同，最终回应无法唯一确定。

## 6. 批内第一行率先生成结束符

**下一步第一行仍参与整批前向调用。返回的第一行不含首个结束符，也不含其后的词元。**

`inference/generate.py:60–61,66–71` 用 `finished` 记下每行是否结束，只有全部结束才在这里跳出。第二行尚未结束且仍有空间，下一步传入 `model.forward` 的 `tokens[:, prev_pos:cur_pos]` 仍取所有行。`inference/generate.py:73–78` 先取每行生成区间，再切到首个 `eos_id` 之前。即使第一行后来又写入词元，也不会进入返回结果。

这些行足以判定参考脚本的调用和返回内容。未展示模型内部实现或显示端，不能据此断言底层每行的实际计算量，或另有逐步预览时会显示什么。

## 7. GET 和 MGET 读取集合键

**按给出的 GET 通用处理函数，客户端会收到 `WRONGTYPE Operation against a key holding the wrong kind of value` 错误。MGET 在集合键对应位置返回空值，继续按顺序返回后续字符串键的值。**

`src/t_string.c:326–334` 对查到的对象要求 `OBJ_STRING`。集合类型不符，`src/object.c:595–599` 先发出共享错误并返回 1，通用处理函数随即返回 `C_ERR`。错误原文见 `src/server.c:1841–1842`。`src/t_string.c:546–558` 的多键循环为非字符串调用 `addReplyNull`，没有提前返回，后续字符串调用 `addReplyBulk`。

缺少 GET 命令入口调用 `getGenericCommand` 的跳转。上述 GET 结论以入口使用该函数为前提。MGET 的逐项行为在 `mgetCommand` 中直接可见。

## 8. 分页迭代器跳过偏移行

**在初始化成功后的第一次 `Read()` 中跳行。途中正常读到末尾立即返回 −1，读取失败立即返回 1。**

`sql/iterators/composite_iterators.cc:116–127,130–136` 显示，正偏移时 `Init()` 把 `m_seen_rows` 设为 `m_limit`，把 `m_needs_offset` 设为真。第一次读取即进入跳行分支。注释解释了推迟跳行的原因，执行器可能要到首次读取前才准备好性能监测的批处理模式。该文件 144–150 行逐行调用下游 `Read()`，遇到非零结果立即原样返回。`sql/iterators/row_iterator.h:109–116` 定义 0 为成功、−1 为记录结束、1 为错误。题设范围内无需其他实现。

## 最容易误读的两项

1. **第 2 题**容易从字段名直接认定分母为 700。需要查看产生 `matching_count` 的赋值或累加语句，以及它相对筛选和条数限制的位置。
2. **第 5 题**容易把保留 0 词元理解为一条也不保留。判断阈值发生在更新索引之后。要核实本例的索引和最终回复，还需看到两个节点列表的构造及 Basic 后端向命令层返回结果的路径。
