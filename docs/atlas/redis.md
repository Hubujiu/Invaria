# 同一个集合，为什么 GET 报错而 MGET 留空？

在主库上读取仍有效的集合键时，GET 发出 `WRONGTYPE`。MGET 为这个键保留一个 `null`，随后继续读下一项。比如键 a 和 c 分别存有字符串“甲”和“乙”，键 b 是集合，那么 `MGET a b c` 返回的三项依次是“甲”、`null`、“乙”。

[打开功能图](../../index.html#atlas/redis/type) · [图数据](../../examples/atlas/redis.flow.json) · [离线摘录](../../vendor/atlas/redis.json) · [Redis 7.2.17 固定源码](https://github.com/redis/redis/tree/83937c51afb53e1c69661c8e1533e0e19b896fe1)

前提是普通客户端、单个主库、权限及参数检查通过，过期清理正常启用。只分析一次读取的一项。下文来自源码，未启动 Redis 或运行其测试。其他版本、集群路由和故障切换另查。

## 怎样读完这条路径

| 先核对什么 | 必要依据 | 为什么保留这一段 |
| --- | --- | --- |
| GET 登记了什么函数 | [命令定义第 2–8 行](https://github.com/redis/redis/blob/83937c51afb53e1c69661c8e1533e0e19b896fe1/src/commands/get.json#L2-L8) | 名称 GET 对应处理函数 getCommand。 |
| GET 用哪个实现 | [getCommand 第 337–339 行](https://github.com/redis/redis/blob/83937c51afb53e1c69661c8e1533e0e19b896fe1/src/t_string.c#L337-L339) | 入口把请求转给 getGenericCommand。单独看到通用方法的实现无法确认本次使用它。 |
| GET 怎么决定返回结果 | [getGenericCommand 第 326–334 行](https://github.com/redis/redis/blob/83937c51afb53e1c69661c8e1533e0e19b896fe1/src/t_string.c#L326-L334) | 先查可见性，再要求字符串类型。空指针路径和类型错误的内部返回值不同。 |
| 谁通知客户端 | [checkType 第 595–599 行](https://github.com/redis/redis/blob/83937c51afb53e1c69661c8e1533e0e19b896fe1/src/object.c#L595-L599) | 调用方只看到真假。被调函数在返回前就已写入错误回复。 |
| 错误名是什么 | [共享回复第 1841–1842 行](https://github.com/redis/redis/blob/83937c51afb53e1c69661c8e1533e0e19b896fe1/src/server.c#L1841-L1842) | 在共享对象初始化处确认协议前缀，不能只看变量名猜测。 |
| MGET 用哪个入口 | [命令定义第 2–8 行](https://github.com/redis/redis/blob/83937c51afb53e1c69661c8e1533e0e19b896fe1/src/commands/mget.json#L2-L8) | 命令登记的是 mgetCommand，有独立的批量处理逻辑。 |
| 同一个键批量读取会怎样 | [mgetCommand 第 546–558 行](https://github.com/redis/redis/blob/83937c51afb53e1c69661c8e1533e0e19b896fe1/src/t_string.c#L546-L558) | 逐个键检查类型，类型不符和未找到都写入空项。保留循环尾部，可确认没有提前结束。 |

最初只取两种读法的类型分支和错误来源，4 段共 29 行。独立试读发现这些片段只能推测 GET 会使用这个通用函数。现在补入两个命令登记和一层转发，7 段共 46 行。第二轮单独试读 26 行判定依据后，又将第 326 行的查键操作列入判定。正式版首次显示 21 行，全部判定共 27 行。可直接查看 [GET 的登记、转发和结果](../../index.html#atlas/redis/key/getSpec~getEntry~get~check~errorText) 与 [MGET 的登记和逐项处理](../../index.html#atlas/redis/key/multiSpec~batch)。二者是平行对照，GET 不调用 MGET。

这里按标准命令登记解释，未推测模块重写命令时的行为。要进一步核对生成的命令表，可看 [GET](https://github.com/redis/redis/blob/83937c51afb53e1c69661c8e1533e0e19b896fe1/src/commands.def#L10873) 和 [MGET](https://github.com/redis/redis/blob/83937c51afb53e1c69661c8e1533e0e19b896fe1/src/commands.def#L10882)。若问题转为「GET 返回空能否说明从未存过」，还要查下面的依据。

## 另外两个常见误读

- [过期判断](https://github.com/redis/redis/blob/83937c51afb53e1c69661c8e1533e0e19b896fe1/src/db.c#L1730-L1744)使用命令时间快照和严格大于。刚好等于截止时间时仍有效。已过期和从未存过的键可能给出相同的空回复。
- [空字符串](https://github.com/redis/redis/blob/83937c51afb53e1c69661c8e1533e0e19b896fe1/src/networking.c#L1056-L1068)有长度为 0 的字符串头。相比之下，[空值](https://github.com/redis/redis/blob/83937c51afb53e1c69661c8e1533e0e19b896fe1/src/server.c#L1879-L1883)在 RESP2 以 `$-1` 表示，在 RESP3 用下划线。[项目测试文本](https://github.com/redis/redis/blob/83937c51afb53e1c69661c8e1533e0e19b896fe1/tests/unit/type/string.tcl#L207-L215)中的空括号不能单独区分协议编码。

## 复核来源

在项目根目录可直接用已保存的摘录定位。第一条命令选中 GET 的分支，第二条从错误定义反查对应的功能节点。

```sh
python -B skills/invaria-flow/scripts/context.py examples/atlas/redis.flow.json --snapshot vendor/atlas/redis.json --ref get
python -B skills/invaria-flow/scripts/context.py examples/atlas/redis.flow.json --snapshot vendor/atlas/redis.json --ref errorText --reverse --depth 2
```

如果已有对应版本的本地 Redis 源码，把 `REDIS_DIR` 换成工作树根目录。校验只读取固定文件和 Git 对象。

```sh
python -B skills/invaria-flow/scripts/check_graph.py examples/atlas/redis.flow.json --repo REDIS_DIR
node scripts/atlas.mjs --check redis REDIS_DIR
```

摘录保留[上游许可证](https://github.com/redis/redis/blob/83937c51afb53e1c69661c8e1533e0e19b896fe1/COPYING)。相关源文件署名为 Salvatore Sanfilippo，年份范围见各原文件头。下列声明随离线摘录一同提供。

```text
Copyright (c) 2006-2020, Salvatore Sanfilippo
All rights reserved.

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:

    * Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.
    * Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.
    * Neither the name of Redis nor the names of its contributors may be used to endorse or promote products derived from this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```
