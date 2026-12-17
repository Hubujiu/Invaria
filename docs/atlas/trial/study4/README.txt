# Cover Atelier 导出到 58%，还能取消吗？

**58% 不能证明文件已生成。** 先显示「正在估算 AVIF 所需时间」，后台给小样本测速。收到估时后，文字改成「正在编码 AVIF」并显示预计时间，数值仍是 58%。弹窗里的文件名也可以提前生成。

点「取消导出」后，结果取决于**主线程先处理哪件事**。屏幕刷新可能滞后，后台发出消息也不等于主线程已接受。

| 先处理的事件 | 下载与提示 |
| --- | --- |
| 测速或整图编码时取消 | 终止后台任务，迟来的成功不能触发下载。显示普通通知「已取消 AVIF 导出」。 |
| 整图成功 | 移除取消监听，后来的取消无法撤回。程序封装文件，报 92%，点击临时下载链接，再报 100%，正常返回后提示「AVIF 已保存到本机下载目录」。实际保存请看浏览器下载记录。 |
| 编码出错 | 不下载，显示错误信息。 |

三种结果都会关闭弹窗、恢复导出按钮并安排焦点返回。若在等字体或背景时就点取消，要等准备成功后进入编码器才会检查取消信号。PNG、JPEG、WebP 也会报 58%，走浏览器画布编码，弹窗没有计时和取消按钮。

## 核对实现

[业务图](cover.flow.json)依据干净提交 `fc3b12b3a944f45b5a1d19963e29307d95b120fb` 静态推演。假设同一次导出、页面未卸载、没有其他操作改写提示，下载链接操作正常。未运行项目或测试，无法确认每个进度值都实际显示或文件已落盘。

- 从 [导出按钮](../target/src/components/EditorShell.tsx#L153) 进入。图中 `format` 连接快照、取消按钮和控制器，`sampling` 连接两次 58% 与后台测速。
- [首次处理即锁定结果](../target/src/lib/avifEncoder.ts#L45) 决定能否走到 [下载链接](../target/src/lib/exportCover.ts#L238)。`cancelled`、`saved`、`failed` 可追至 [提示和收尾](../target/src/components/EditorShell.tsx#L105)。

在本目录用随附技能复核。第二条去掉 `--lines 100` 可先看决定事件先后的 21 行。

```sh
python -B ../current/scripts/check_graph.py cover.flow.json --repo ../target
python -B ../current/scripts/context.py cover.flow.json --repo ../target --reading --lines 100
python -B ../current/scripts/context.py cover.flow.json --repo ../target --ref modalProps --to finishOnce --lines 50
```
