# Cover Atelier 的 AVIF 导出为什么停在 58%？

**58% 不能证明文件已经生成。** 它是固定阶段值。先显示「正在估算 AVIF 所需时间」，小样本测速后改为「正在编码 AVIF」，同时给出预计时间范围，仍是 58%。已用时间独立计时，超过预计时间也不会自动取消。

| 点「取消导出」时，页面先处理了什么 | 这次导出的结果 |
| --- | --- |
| 测速或整图编码时先处理取消 | 停止后台编码，不发起下载。显示「已取消 AVIF 导出」。 |
| 先接受整图结果，哪怕屏幕还停在 58% | 取消已来不及。后续顺利时，程序上报 92%「正在准备下载文件」，请求浏览器下载，再上报 100%「导出完成」，提示「AVIF 已保存到本机下载目录」。是否落盘请看浏览器下载记录。 |
| 编码先报错 | 不下载，显示错误信息。 |

三种结果都会关闭进度窗、恢复编辑，并尝试把焦点送回导出按钮。若在等字体或背景时就点取消，可能仍需等待。准备顺利才会在编码入口发现取消，若背景先加载失败则显示读取错误。

**PNG、JPEG、WebP 也有 58% 编码阶段，均没有这个取消按钮或计时栏。**

## 核对实现

[业务图与逐行证据](cover.flow.json) 中可对照 `cancelAfterEstimate` 和 `lateCancel` 两条路径。按仓库根目录定位源码。

| 核对点 | 关键证据 |
| --- | --- |
| 两次 58% | `src/lib/exportProgress.ts:38–43`、`src/lib/exportCover.ts:211–225`、`src/workers/avifEncoder.worker.ts:38–51`。先预热、测小图，`estimate` 只更新预估，`success` 才携带整图字节。 |
| 取消生效的界线 | `src/lib/avifEncoder.ts:35–77`。预先取消会跳过 Worker。运行中首次进入 `finish` 就设置 `settled`、移除监听、终止 Worker，再拒绝为 `AbortError` 或普通错误，或返回字节。成功后到 `link.click()` 没有再次检查信号。 |
| 下载与提示 | `src/lib/exportCover.ts:214–241`、`src/components/EditorShell.tsx:92–128,184–191`、`src/components/ExportProgressModal.tsx:73–89`。其他格式用 `canvas.toBlob`，空结果或 MIME 不匹配均不下载。 |

版本 `fc3b12b3a944f45b5a1d19963e29307d95b120fb`，工作区干净。仅静态核对 TypeScript，假设单次导出且页面保持打开。图中均为路径示意，未运行项目或测试。已有模拟 Worker、弹窗静态渲染及 PNG 回调测试，不能验证实际点击竞态、逐帧显示或文件落盘。

在本目录用 Python 3.12 复核图结构、提交和源码锚点。TypeScript 调用归属由人工核对。

```sh
python3 -B -X utf8 ../baseline/scripts/check_graph.py cover.flow.json --repo ../target
```
