# 代码题独立作答

## 1. 周期余额与预计到期日

**2449 分对应 2026-12-01，2450 分对应 2027-01-01。** 无月费时取周期资费 2450 分。整数除法分别得到 0 期和 1 期。当前周期末日已包含在有效期内，固定周期分支在该日上分别加 0 天和 31 天。这里按题设将“当前周期有效”理解为起止日含首尾正好 31 天，今天在周期内。

依据为 `src/desktop/package_detail.cpp` 第 58–63、74–77、163–164、173–180、197–201 行。

## 2. 记录页的两项计数

**显示 `500 / 700 条`。** 左侧取实际展示的行数，右侧取通过级别、时间和搜索条件的全部记录数，包括符合条件但没有展示的 200 条。读取时先增加总数，再做筛选，通过后增加匹配数，最后才受列表容量限制。返回结构的第二项是匹配数，界面把它命名为 `total`，读取总数 900 没有传到这个位置。

依据为 `src/desktop/logs.cpp` 第 179–197、200–204 行，`src/desktop/logs.hpp` 第 26–29 行，`src/nsh/host.cpp` 第 164–171 行，`src/nsh/src/backend.rs` 第 319–320 行，`src/nsh/src/lib.rs` 第 350–352 行，`src/nsh/src/pages.rs` 第 1853–1854 行。跨语言传递及结果归属按题设成立。

## 3. 当天补绑后是否补做预约

**当天不会补做这次定时重连。** 首次满足触发条件时，`&&` 先求值 `due()`，它在返回真之前就把当天写入 `last_run_`。随后无账号使条件失败，没有调用 `scheduled_reconnect()`。补绑更新账号后，同一计时对象再次检查会因 `day <= last_run_` 返回假。若保存账号时另有 `connect_after`，那是独立的认证入口。

依据为 `src/nsh/host.cpp` 第 218–220、234–241、284–286 行，`src/desktop/platform.cpp` 第 161–172 行，`src/desktop/backend.cpp` 第 1105–1109 行。结论限于沿用同一 `Host` 的检查路径，片段未展示宿主生命周期。

## 4. 并行工具部分要求终止

**按题设无干预、正常进入下一轮的路径，会再发起模型请求。** 终止要求该批非空且每条最终回执的 `terminate` 都严格等于 `true`。第二条不满足，所以批次返回 `terminate = false`，循环设 `hasMoreToolCalls = true`。即使没有追加消息，下一轮的条件也成立，正常路径会调用 `streamAssistantResponse`，进而调用 `streamFunction`。

依据均在 `packages/agent/src/agent-loop.ts` 第 656–659、690–692、276–281、295–308、192–196、250–252、412–417 行。片段没有展示并行回执数组的构造，也缺第 197–249 行从准备下一轮到请求之间的控制流。这里按题设将两条回执视为该数组的全部内容，将“无干预”理解为没有提前结束。如果允许 `finishTurn` 返回 `end`，第 298–300 行会直接返回，单凭批次结果无法确定一定发出请求。

## 5. 仅有系统消息和一条提问时手动压缩

**命令成功返回 `No compactable history yet.`，不生成摘要。** 首条系统消息使可压缩起点为下标 1。手动压缩传入保留量 0，逆序循环先处理末条用户消息，把保留起点设为 1，才检查累计词元是否达到 0。即使该条计量为 0 也立即停止。两个起点相等，范围为 `null`，调用摘要逻辑之前就返回了。

依据为 `packages/compaction/compaction-basic/src/region.ts` 第 104–105、132–142 行，`packages/compaction/compaction-basic/src/index.ts` 第 444–454 行，`packages/core/agent-loop/src/agent.ts` 第 212–216 行，`packages/compaction/command-compact/src/index.ts` 第 68–69 行。

## 6. 同批中先结束的一行

**下一步仍会把第一行送入模型计算，显示时会剔除第一个生成结束符及其后的全部词元。** 结束标记按行累积，只有所有行都结束才提前跳出。第二行仍在生成，下一次前向调用用 `tokens[:, prev_pos:cur_pos]` 取整批。返回前逐行去掉提问部分，截到第一个结束符之前，再解码打印。片段没有模型内部实现，能确认的是脚本没有在前向调用前筛掉第一行。

依据为 `inference/generate.py` 第 57–61、66–78、150–154 行。

## 7. GET 与 MGET 读取集合键

**GET 返回 `WRONGTYPE Operation against a key holding the wrong kind of value` 错误。MGET 在该位置返回空值，后续字符串键仍按顺序返回各自的值。** GET 类型检查失败时已写入错误并退出。MGET 按键循环，遇到非字符串只给该项写入空值，循环继续。

依据为 `src/commands/get.json` 和 `src/commands/mget.json` 各第 8 行，`src/t_string.c` 第 326–334、337–339、546–558 行，`src/object.c` 第 595–599 行，`src/server.c` 第 1841–1842 行。两个查找函数的实现未给出，按题设将存在且未过期的集合键视为查找到的非字符串对象。

## 8. 分页迭代器跳行

**初始化成功后的第一次 `Read()` 才跳过前几行。跳行途中正常到末尾返回 `-1`，读取失败返回 `1`。** 正偏移使初始化把已见行数设为上限，并置待跳行标记。首次读取进入该分支，注释说明执行器可能到此时才准备好批处理模式。跳行循环遇到任何非零下游返回值都会立即原样返回。

依据为 `sql/iterators/composite_iterators.cc` 第 116–127、130–136、144–150 行及 `sql/iterators/row_iterator.h` 第 109–116 行。第 137–143 行未展示，首次读取的时机由入口条件和注释共同支持，途中传回的值由循环直接给出。

## 9. AVIF 导出先取消后收到成功消息

**界面提示“已取消 AVIF 导出”，不会发起下载。** 估时消息只更新进度。决定先后的是编码器的 `finish`，首次进入先把 `settled` 置真，移除取消监听并终止工作线程，再执行回调。题设中 `handleAbort` 先进入，令 Promise 以 `AbortError` 拒绝。即使成功消息随后到达，再次进入 `finish` 也会直接返回。等待编码时已抛出错误，后面的下载链接点击不会执行，界面走取消分支。

依据为 `src/lib/avifEncoder.ts` 第 24–27、45–70、77 行，`src/lib/exportCover.ts` 第 213–225、231–239 行，`src/components/EditorShell.tsx` 第 105–113 行。取消按钮到信号触发的实现未展示，题设已给出取消回调确实先执行。

## 10. 格式化试运行与返回值

**仅用 `--dry-run` 时输出一行 `A.java`，文件保持原样，`Main.formatFiles` 返回 0。再加 `--set-exit-if-changed` 后仍只输出这一行，文件仍保持原样，返回值变为 1。** 输入与输出文本不同使 `changed()` 为真。合法的试运行不会同时原地写入，输出分支打印结果路径。只有开启变化退出选项才会因本次差异把初值为真的 `allOk` 置假。

以下文件均在 `core/src/main/java/com/google/googlejavaformat/java/` 下。依据为 `FormatFileCallable.java` 第 39–41 行，`CommandLineOptions.java` 第 194–195 行，`CommandLineOptionsParser.java` 第 118–123 行，`Main.java` 第 138、174–175、182–191、197–203、209、278–281 行。实际打印的是 `result.path()`，此处按题给路径 `A.java` 表示，片段未展示路径构造。

## 最容易误读的两项

- **第 4 题**容易把“批次不终止”直接当成“模型请求已经发出”。要把条件结论核实到实际调用，还需并行回执的收集代码、`finishTurn` 的实际决定和 `runLoop` 第 197–249 行。
- **第 3 题**容易把 `last_run_` 当成重连成功日。它在检查账号之前就已写入。若要把结论推广到补绑的完整生命周期，还需确认补绑过程中是否重建 `Host`、重置 `reconnect` 或另行安排重试。
