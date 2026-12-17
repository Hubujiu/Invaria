# Cover Atelier 导出 AVIF 时，58% 还能取消吗？

**58% 不能证明文件已经生成。** 先看弹窗文案。「正在估算 AVIF 所需时间」表示用小样本测速。「正在编码 AVIF」表示已收到测速结果，旁边会显示预计用时和已用时间。两次都固定报 58%，看不出整图完成了多少。

点「取消导出」会发出取消请求。**能否拦住下载，取决于主线程先处理哪件事。**

| 先处理的事件 | 下载和界面结果 |
|---|---|
| 测速或整图编码期间收到取消 | 终止后台线程，跳过下载。清除错误，显示「已取消 AVIF 导出」。 |
| 已接受整图成功，即使画面还停在 58% | 取消已经来不及。应用把整图数据打包，报 92%「正在准备下载文件」，点击下载链接，清理后报 100%「导出完成」，正常返回时提示「AVIF 已保存到本机下载目录」。 |
| 编码报错 | 不发起下载，显示错误原因。 |

三种结果都会关闭进度弹窗、恢复编辑，并尝试把焦点移回导出按钮。进度上报可能快于画面刷新。实际保存结果请看浏览器下载记录，页面没有收到写盘确认。

**PNG、JPEG、WebP** 也会报 58%，由浏览器画布编码，弹窗没有这套计时和取消按钮。

## 核对实现

[可编辑业务图](cover.flow.json)固定在 `fc3b12b3a944f45b5a1d19963e29307d95b120fb`，工作区干净。以下为单次导出的静态推演，假设页面保持打开、前置绘制与下载调用正常。未运行项目或测试。

- 从 `src/components/EditorShell.tsx:92–128,153,184–192` 看按钮、信号和收尾。更早在等待字体或背景时取消，需等 `encodeAvif` 入口检查，届时跳过创建线程。
- 对照 `src/lib/exportProgress.ts:36–46` 与 `src/lib/exportCover.ts:211–242` 看两次 58% 和下载。按 `src/workers/avifEncoder.worker.ts:35–56` 核对测速消息只带时间，成功消息才带整图数据。
- 关键在 `src/lib/avifEncoder.ts:45–77`。取消、成功、错误共用一次性的 `finish`，先移除取消监听并终止线程，再交出结果。估时回调单独返回，不经过这道判断。成功后到点击链接之间没有再次检查取消。

在本目录用技能脚本复核。第二条只看两次 58%，第三条反查哪些分支依赖终局判断，最后一条按题读完整证据。

```bash
python -B ../final/scripts/check_graph.py cover.flow.json --repo ../target
python -B ../final/scripts/context.py cover.flow.json --repo ../target --node encoding --depth 1 --lines 26
python -B ../final/scripts/context.py cover.flow.json --repo ../target --ref finish --reverse
python -B ../final/scripts/context.py cover.flow.json --repo ../target --reading --lines 250
```
