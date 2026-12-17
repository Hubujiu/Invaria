# SCAU-Link 的套餐、重连与记录页

这三张图取自 [Hubujiu/SCAU-Link 的同一提交](https://github.com/Hubujiu/SCAU-Link/tree/32a153e0bf6a9fd70e7a3acee5d1962c924c5514)。每张图默认选中能解释结果的节点。沿问题展开本地片段，就能在界面、后台和跨语言接口之间往返。

| 问题 | 先看哪个节点 | 在给定条件下会发生什么 |
| --- | --- | --- |
| [余额多一分，期限能差一个月吗？](../../examples/atlas/scau.flow.json) | 余额可续期数 | 例中每期 31 天，费用 24.50 元。余额由 24.49 元增至 24.50 元，预计期限从本期末 2026 年 12 月 1 日延长到 2027 年 1 月 1 日。 |
| [错过重连时间还会补做吗？](../../examples/atlas/scau-reconnect.flow.json) | 当天重连机会 | 客户端已开启预约，休眠跨过预约后可以补做。到点检查时缺少账号，稍后再补绑，同一个定时器今天也不会再试。 |
| [记录页的 500 / 700 条是什么意思？](../../examples/atlas/scau-logs.flow.json) | 只展示前 500 条 | 假设有 900 条参与筛选，其中 700 条符合条件。页面展示前 500 条，右侧显示全部 700 条命中记录。 |

## 哪些代码能解释结果

**套餐**　学校未返回到期日，服务正常，当前处于按固定天数计费的有效周期内时，[余额除以周期费](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/package_detail.cpp#L173-L180)只取整期数。[日期计算](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/package_detail.cpp#L197-L202)以本期末为起点。两段共 14 行，只核查除法和续期公式。再读 [cycleCheck](../../index.html#atlas/scau/budget/wholePeriods~cycleCheck) 的 7 行，合计 21 行，能确认第二个日期是本期末。另查三个环节就能从固定资费追到实际返回日期。

- [费率选择](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/package_detail.cpp#L163-L165)说明没有月费时用周期费，例中为 2450 分。
- [第 180 至 196 行](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/package_detail.cpp#L180-L196)是完整的月费分支。题中没有月费，直接进入第 197 行的固定周期检查。
- [开始与结束日转换](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/package_detail.cpp#L50-L64)及[最终返回](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/package_detail.cpp#L74-L78)按原年、月、日转换。年份在可用范围内时不会额外偏移一天。

资费只用于说明边界，客户端算出预计日期不会触发续费。[离线片段](../../vendor/atlas/scau.json)

**重连**　[调用处](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/nsh/host.cpp#L234-L241)跳过加载状态，然后依次检查时钟、账号和连接状态。[时钟判定](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/platform.cpp#L170-L173)在返回成功前先记下今天。这 12 行只解释判断顺序。

[宿主成员](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/nsh/host.cpp#L218-L220)将账号列表与定时器分开存放。[补绑回执](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/nsh/host.cpp#L284-L291)替换账号列表，沿用原定时器的日期记录。即便重建定时器，[新对象](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/platform.hpp#L26-L31)没有上次观察日期，第一次不会[触发预约](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/platform.cpp#L161-L173)。同一天、同一预约且时钟正常向前走，后续也不会再次跨过目标时间。保存后可另行[请求即时登录](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/backend.cpp#L1105-L1111)，这条路径有独立的条件。[离线片段](../../vendor/atlas/scau-reconnect.json)

**日志**　从 [页面文字](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/nsh/src/pages.rs#L1851-L1858)向上游追，变量 `total` 来自 [Rust 页面状态](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/nsh/src/lib.rs#L350-L353)保存的第二个值。[Rust 回调](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/nsh/src/backend.rs#L319-L323)和 [C++ 赋值](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/nsh/host.cpp#L164-L172)两端都使用 `matching_count`。这四段共 26 行，只能核对字段传递。分母为何是 700，关键要看赋值前的计数过程。

1. [每次查询新建筛选器](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/backend.cpp#L412-L415)，[两个计数均从零开始](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/logs.hpp#L33-L38)。
2. [逐条考虑记录](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/logs.cpp#L179-L198)时，先增加总数，通过级别、时间与关键词筛选后才增加命中数，最后检查显示名额。名额已满只影响保留哪些行。
3. [查询结束时](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/backend.cpp#L459-L464)，[返回值](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/logs.cpp#L200-L205)按[结构声明顺序](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/logs.hpp#L26-L29)放入列表、命中数、总数。[发回事件](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/backend.cpp#L1228-L1237)沿用这份结果。

若还想了解展示上限或跨语言接口，可继续展开以下三处。

- 从 `countText` 展开 `createSelection → limitValue`，查看默认上限 500。
- 从 `rustCount` 展开 `receiveContext → registerReceive → registerHost`，查看回调如何交给 C++。再看 `dispatchHost → deliver`，找到实际转发位置。
- 从 `sendCount` 展开 `hostLayout → rustLayout`，对照两边结构末尾的字段。另查 `rustRepr` 了解布局声明。静态字段对照无法确认编译后二进制的实际布局。

[日志离线片段](../../vendor/atlas/scau-logs.json)

## 完整问题要核查多少行

上面的 14 行、12 行和 26 行各回答一个局部问题。要把输入一直核对到输出，可以在「关键代码」里展开「核对来源与例外」。[测量明细](measurements.md)给出每组原文和删去后可能产生的误判。表中按同一文件的行号去重。

| 问题 | 首先显示 | 全部判定行 | 完整片段 |
| --- | ---: | ---: | ---: |
| 套餐余额增加 1 分，日期怎么变 | 12 行 | 27 行 | 8 段，共 53 行 |
| 到点时没有账号，补绑后是否重连 | 15 行 | 33 行 | 7 段，共 54 行 |
| 页面日志分母为什么是 700 | 14 行 | 32 行 | 12 段，共 88 行 |

## 本地复核

[完整核查清单](measurements.md)按问题列出必要片段和各段的作用。以下命令可在 Invaria 根目录按需复核局部路径。每组先看直接结果，再追到决定结果的实现。最后一条从 C++ 回查依赖它的业务节点。

```sh
python -B skills/invaria-flow/scripts/context.py examples/atlas/scau.flow.json --snapshot vendor/atlas/scau.json --node budget --to fixedDate --lines 14
python -B skills/invaria-flow/scripts/context.py examples/atlas/scau.flow.json --snapshot vendor/atlas/scau.json --node budget --to forecast --lines 19
python -B skills/invaria-flow/scripts/context.py examples/atlas/scau-reconnect.flow.json --snapshot vendor/atlas/scau-reconnect.json --node slot --to markDay --lines 12
python -B skills/invaria-flow/scripts/context.py examples/atlas/scau-reconnect.flow.json --snapshot vendor/atlas/scau-reconnect.json --node slot --to applyAccount
python -B skills/invaria-flow/scripts/context.py examples/atlas/scau-logs.flow.json --snapshot vendor/atlas/scau-logs.json --node limited --to sendCount --lines 26
python -B skills/invaria-flow/scripts/context.py examples/atlas/scau-logs.flow.json --snapshot vendor/atlas/scau-logs.json --node limited --to matching
python -B skills/invaria-flow/scripts/context.py examples/atlas/scau-logs.flow.json --snapshot vendor/atlas/scau-logs.json --ref sendCount --reverse
```

离线模式检查图和片段是否一致。具备上述固定提交的本地工作副本时，令 `SCAU_REPO` 指向其根目录，另行对照 Git 中被引用的文件。

```sh
for graph in scau scau-reconnect scau-logs
do
  python -B skills/invaria-flow/scripts/check_graph.py "examples/atlas/$graph.flow.json" --repo "$SCAU_REPO"
done
```

摘录来自 SCAU-Link 作者及贡献者，原项目使用 [GPL-3.0](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/LICENSE)，三份离线片段各附许可全文。本文只对照固定版本的代码和测试预期。没有运行该应用或其测试、访问学校服务、读取用户日志或发起实际联网操作。
