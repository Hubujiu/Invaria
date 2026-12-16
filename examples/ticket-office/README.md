# 票已售罄，候补顾客会收到什么

从 [购票流程](../../atlas.html#flow?f=counter.py%3A%3Apurchase) 点开红色的 `WAITING`，再对照 [候补 PR](../../atlas.html#pr) 和 [修复 PR](../../atlas.html?project=fix#pr)。

| 版本 | 顾客能观察到的结果 | 测试实际检查了什么 |
| --- | --- | --- |
| `56e0d37` | 出票或告知售罄 | 已有的两个出口 |
| `31e04f4` | 满座且允许候补时，名单有新顾客，窗口返回 `None` | 新测试只断言名单，三项均通过 |
| `961dce7` | 同一条路径返回“正在候补” | 同时断言名单与答复 |

第二版改动了产生结果的 `booking.place`，接收结果的 `counter.purchase` 保持原样。审查时应同时看到两端。虚线指向缺少的处理，真实执行仍会从函数末尾返回。

这里有一份显式的[分层约定](policy.json)。窗口只调订票业务，订票业务可调台账，台账不反向访问窗口。第二版还引入两处越层调用和一个依赖环。变更图中四个问题各有源码证据。

## 自行重建

从 Invaria 根目录运行。使用随附的 [Git 历史](../../vendor/ticket-office.bundle) 即可复核，不需要远程服务。克隆目标使用新目录。

```sh
git clone vendor/ticket-office.bundle output/tickets
python -B -X utf8 skills/invaria-flow/scripts/analyze.py output/tickets --base HEAD~2 --head HEAD~1 --policy examples/ticket-office/policy.json --labels examples/ticket-office/ticket.labels.json --entry counter.py::purchase --entry counter.py::available --out output/tickets-pr
python -B -X utf8 skills/invaria-flow/scripts/analyze.py output/tickets --base HEAD~1 --head HEAD --policy examples/ticket-office/policy.json --labels examples/ticket-office/fix.labels.json --entry counter.py::purchase --entry counter.py::available --out output/tickets-fix
```

将任一命令中的 `--out` 换成 `--verify` 可复核图纸。再加 `--fail-on new`，候补变更会返回退出码 4，修复变更会返回 0。两份标签只提供读者用语和对应的源码指纹。
