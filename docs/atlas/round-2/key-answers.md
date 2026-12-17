# 独立阅卷答案

以下行号均指题中摘录的源文件。结论按题设限定，仅在缺少会影响判断的连接时另作说明。

## 1. 余额与预计到期日

**2449 分对应 2026-12-01，2450 分对应 2027-01-01。** 无月费时取每期资费 2450 分。整数除法分别得到 0 期和 1 期。固定周期分支校验服务、周期首尾含当日的天数和日期上限后，从当前周期末日加上整期数乘以 31 天。因此前者仍是原末日，后者延后 31 天。月费分支中的减一天规则不适用。

依据见 `src/desktop/package_detail.cpp` 第 164、176–180、197–201、75–77 行。

## 2. 记录页计数

**显示 `500 / 700 条`。** 左边是本次返回列表的长度。右边包括通过级别、时间和搜索条件的全部 700 条，其中有 200 条未展示。读入时先增加 `total_`，通过筛选后才增加 `matching_`，再处理列表上限。`finish()` 的第二项对应 `matching_count`，跨语言传给界面的 `total` 取自这个字段。900 是第三项 `total_count`。

依据见 `src/desktop/logs.cpp` 第 180–191、204 行，`src/desktop/logs.hpp` 第 26–28 行，`src/nsh/host.cpp` 第 170–171 行，`src/nsh/src/backend.rs` 第 320 行，`src/nsh/src/lib.rs` 第 351 行，`src/nsh/src/pages.rs` 第 1854 行。回调装配由题设保证。

## 3. 当天补绑后的预约重连

**同一计时器当天不会补做。** C++ 的 `&&` 从左到右短路。首次满足触发条件时，`due()` 在返回真之前已经写入 `last_run_ = day`。随后账号检查失败，本次没有调用 `scheduled_reconnect()`。补绑后，同一天再次检查会被 `day <= last_run_` 挡住。题中的首次满足条件指已经符合跨过预约时间的判定，若是对象初始化后的第一次采样，`previous_day_ == 0` 本身就不符合条件。

依据见 `src/nsh/host.cpp` 第 218–220、235、238–240、284–287 行，`src/desktop/platform.cpp` 第 162–172 行，`src/desktop/platform.hpp` 第 27–28 行。这里按同一 `Host` 持续检查作答。摘录显示账号变更会更新账号目录，未显示重建或重置计时器的逻辑。

## 4. 并行批次的终止标志

**按题设正常继续、无干预的路径，会再请求一次模型。** 两条最终回执中只有第一条要求终止，`every(...terminate === true)` 为假。并行批次返回 `terminate = false`，循环置 `hasMoreToolCalls = true`。即使没有待处理消息，下一轮的循环条件仍成立，接下来由 `streamAssistantResponse` 调用 `streamFunction`。

依据均在 `packages/agent/src/agent-loop.ts` 第 525–532、658、691、276–281、295、298–308、192、194–196、251、412 行。这里把“无干预”理解为 `finishTurn` 不返回 `end`，并按实际走并行分支理解题设。若仅知两条回执，**无法唯一确定是否发出请求**。第 298–300 行允许直接结束，第 196 行之后到第 251 行之间的准备流程也未完整给出。回执本身只能确定循环标志。

## 5. 仅有系统消息与用户提问时运行 /compact

**命令成功返回 `No compactable history yet.`，不会生成摘要。** 开头的系统消息使首个可压缩下标为 1。手动压缩传入保留阈值 0。倒序循环先计入下标 1 的用户消息并设置 `keepFromIdx = 1`，再判断阈值。即便词元数为零也会立即停止。此时 `keepFromIdx <= firstIdx`，范围为 `null`，在调用 `compactSurfaceRegion` 前已返回。空闲时维护任务把该返回值传给命令。

依据见 `packages/compaction/compaction-basic/src/region.ts` 第 104–105、132、134–142 行，`packages/compaction/compaction-basic/src/index.ts` 第 444、448–454 行，`packages/core/agent-loop/src/agent.ts` 第 201–202、212–216 行，`packages/compaction/command-compact/src/index.ts` 第 68–69 行。

## 6. 第一行先生成结束符

**下一步仍将第一行送入模型，输出中不会显示第一个结束符及其后的词元。** 第二行尚未结束，`finished.all()` 为假。下一步 `model.forward` 取 `tokens[:, prev_pos:cur_pos]`，首维包含两行。整理结果时逐行取出生成部分，再截到第一个结束符之前，文件模式只解码并打印截取后的结果。

依据见 `inference/generate.py` 第 60–61、66–71、73–78、150–154 行。这里判断脚本送入模型的批次，模型内部是否另有计算优化未给出。

## 7. GET 和 MGET 读取集合键

**GET 的类型错误回复为 `WRONGTYPE Operation against a key holding the wrong kind of value`。MGET 的该项为 null，后续正常字符串键仍按原顺序返回各自的值。** GET 对取得的非字符串对象调用类型检查。检查函数先发送共享错误对象，再返回 1，调用者随即返回 `C_ERR`。MGET 逐键循环，遇到非字符串只写入一个空值，随后继续循环，正常字符串走 `addReplyBulk`。

依据见 `src/commands/get.json` 和 `src/commands/mget.json` 各第 2、8 行，`src/t_string.c` 第 337–338、329–330、546–558 行，`src/object.c` 第 595–597 行，`src/server.c` 第 1841–1842 行。GET 第 329 行以前取得 `o` 的代码未给出，以上按题设读取到该集合对象作答，无法用摘录独立核实 GET 的查键过程。

## 8. 分页偏移及跳行信号

**在初始化成功后的第一次 `Read()` 中跳行。中途正常到末尾返回 `-1`，读取失败返回 `1`。** 偏移量为正时，`Init()` 将 `m_seen_rows` 设成 `m_limit`，并设置 `m_needs_offset = true`。首次读取因此进入跳行分支，最多向下游读取偏移量指定的行数。读到非零返回码便原样向上传递，保留了结束与错误的区别。

依据见 `sql/iterators/composite_iterators.cc` 第 116–122、127–128、130–134、144–149 行及 `sql/iterators/row_iterator.h` 第 110–116 行。

## 9. AVIF 取消与成功消息的先后

**若先执行的是题中编码器的 `handleAbort`，界面提示“已取消 AVIF 导出”，不会发起下载。** 估时消息只更新进度并返回。`handleAbort` 先进入 `finish`，设置 `settled = true`，移除监听、终止工作线程，再用名为 `AbortError` 的错误拒绝 Promise。成功消息即使随后进入同一个 `finish`，也会在检查 `settled` 时返回。`await encodeAvif(...)` 因拒绝而中断，后面的 `link.click()` 不会执行。外层捕获该错误、清除错误状态并设置取消提示。

决定先后的是 `src/lib/avifEncoder.ts` 第 45–52、55、59–60、65、68–69、77 行，错误名见第 25–27 行。下载路径见 `src/lib/exportCover.ts` 第 213–214、219–223、233–238 行，界面处理见 `src/components/EditorShell.tsx` 第 105、107–110 行。摘录未展示 `exportCover` 把信号传入 `encodeAvif` 的那一行。若“取消回调”仅指界面按钮回调，无法据此唯一确定编码器是否收到取消。

## 10. Java 格式化的 dry-run

**仅用 `--dry-run` 时输出一行 `A.java`，不改文件，`Main.formatFiles` 返回 0。再加 `--set-exit-if-changed` 后输出和文件状态不变，返回值变为 1。** 输入输出文本不同使 `changed()` 为真。合法的 dry-run 选项排除了原地写入，变更分支只打印结果路径。初始 `allOk = true`，第二个选项默认为假，启用后遇到变更才会把 `allOk` 置为假。

依据均在 `core/src/main/java/com/google/googlejavaformat/java/` 下，见 `FormatFileCallable.java` 第 40 行，`CommandLineOptions.java` 第 195 行，`CommandLineOptionsParser.java` 第 118–122 行，`Main.java` 第 138、174–175、182–186、191、197–202、209、278–279 行。输出取自 `result.path()`，这里按题给路径 `A.java` 书写。

## 最容易误读的两项及补证

- **第 4 题**容易把继续循环的标志等同于请求已发出。要独立确认实际调用，需要该轮 `finishTurn` 的决策以及 `runLoop` 第 196 至 251 行之间的完整控制流。
- **第 9 题**容易混淆界面取消操作和编码器已收到取消信号。要从按钮操作证明结论，需要按钮调用 `abort()` 的实现，以及 `exportCover` 向 `encodeAvif` 传递同一信号的代码。
