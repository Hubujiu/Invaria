# Cover Atelier 导出停在 58%，取消还来得及吗？

**58% 只表示进入编码阶段，不能据此判断文件已生成。** AVIF 先显示“正在估算 AVIF 所需时间”，用小图测速。收到估算后改为“正在编码 AVIF”，显示预计时长范围和已用时间，仍是 58%。超过预计时间也不会自动取消。

能否阻止下载，取决于主线程先处理哪个结果。即使屏幕仍显示 58%，也要以最后的提示为准。

| 先处理的结果 | 下载和界面 |
| --- | --- |
| 在测速或整图编码时处理了取消 | 停止编码，不发起下载。显示“已取消 AVIF 导出”。 |
| 整图成功，取消来晚了 | 生成文件数据，报 92%，点击下载链接，再报 100%。正常返回后显示“AVIF 已保存到本机下载目录”。迟到的取消无法撤回请求。请在浏览器下载记录中确认是否保存成功。 |
| 编码出错 | 不发起下载。显示错误原因，可重试。 |

这三种结果都会关闭弹窗、恢复导出按钮。**PNG、JPEG、WebP** 也会报 58%，没有这个取消按钮或计时区。若更早在等待字体或背景时取消 AVIF，要等到编码入口才检查，之前若读图失败会先显示错误。

## 核对自写实现

[业务图](cover.flow.json)从 [EditorShell 的导出按钮](../target/src/components/EditorShell.tsx#L153)进入。对照 [阶段表](../target/src/lib/exportProgress.ts#L38) 和 [估时回调](../target/src/lib/exportCover.ts#L211)，再看 [Worker 的两次消息](../target/src/workers/avifEncoder.worker.ts#L35)。`estimate` 只更新提示。[finish](../target/src/lib/avifEncoder.ts#L45) 首次执行就移除取消监听并终止 Worker。取消以 `AbortError` 退出，成功则继续到 [下载链接](../target/src/lib/exportCover.ts#L231)，中途没有第二次取消检查。

在本目录运行以下命令可检查图、查看两次 58% 的原文，并由结束条件反查弹窗。

```sh
python -B ../revised/scripts/check_graph.py cover.flow.json --repo ../target
python -B ../revised/scripts/context.py cover.flow.json --repo ../target --node estimate --to encodeCall
python -B ../revised/scripts/context.py cover.flow.json --repo ../target --ref finish --reverse --to modalProps --lines 33
```

固定提交 `fc3b12b3a944f45b5a1d19963e29307d95b120fb`，工作树干净。仅静态推演一次导出，假定页面保持打开，其他操作不覆盖通知。未运行项目或测试，无法保证每次进度更新都实际显示或文件成功落盘。
