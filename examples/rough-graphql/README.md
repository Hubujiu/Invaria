# 烘焙店的两个批次查询

[在图上搜索 lotCount](../../atlas.html?project=graphql#operations?s=lotCount)。两处查询用了同一个名字。先看各自的接口定义，再沿声明与实现分别核对。

| 入口 | 为什么得到这个结果 |
| --- | --- |
| 品鉴柜台的 `lotCount` | [批次类](roastery/desk/catalog.py) 声明字段，父类实现返回 3。[柜台](roastery/gateway.py) 覆盖该实现，返回 **12**。 |
| 历史档案的 `lotCount` | [另一套接口](roastery/archive.py) 返回 **−1**。本仓的 [URL 配置](urls.py) 只把柜台传给视图。 |
| 柜台的 `gramsLeft` | [余量字段](roastery/desk/counter.py) 显式指定了 [库存读数](roastery/selectors.py)。它返回 450，而同名约定方法会返回 −1。 |
| 柜台的 `weigh` | [柜台声明](roastery/gateway.py) 为称重操作改了公开名称。[受理方法](roastery/commands.py) 只检查克数是否为正。 |

柜台有六个根字段，归档有三个。详情的口味字段属于内层对象。部分根字段使用框架默认行为，在图上只定位到声明。不能由一套接口内的同名字段推断另一套接口的行为。

## 自己复核

在项目根目录执行。前两条只读取源码和[已记录的结果](observations.json)，无需安装 Django 或 Graphene。

```sh
python -B skills/invaria-flow/scripts/analyze.py examples/rough-graphql --labels examples/rough-graphql/atlas.labels.json --out output/roast
python -B scripts/replay-roast.py
```

单独复演时，在安装了 Graphene 2.1.9、graphql-core 2.3.2 的隔离环境中运行 `python -I -B scripts/replay-roast.py --replay`。该命令只运行这个已知样本。记录涵盖 12 次进程内请求，包括跨接口误用、改名前的名称和称重边界。它没有启动 HTTP 服务，也无法证明部署状态。
