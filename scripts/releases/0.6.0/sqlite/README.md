# 两个进程同时预留库存

这个实验检查不同 SQLite 版本在两个独立进程中访问同一临时文件时，能否看见一致的库存、事件和事务边界。使用 Node.js 24.22.3 与为其 ABI 编译的可信 `better-sqlite3` 12.6.2。该原生模块不随 Invaria 发布，门禁不会加载它。测试只在临时目录操作自己创建的数据库。

```sh
driver=/absolute/path/to/node_modules/better-sqlite3
dir=scripts/releases/0.6.0/sqlite
unshare -Ucn --pid --fork --mount-proc node "$dir/run.mjs" "$driver"
unshare -Ucn --pid --fork --mount-proc node "$dir/run.mjs" "$driver" --events
```

协调进程让两个子进程分别使用 Node 内置驱动和外部原生驱动，两边先后充当持锁方。每个临时库初始化后，脚本读取双方实际使用的日志模式。默认回滚日志和 WAL 各跑两轮，每轮分别发 8 和 64 个请求。每个进程每次只有一个在途请求，一个请求对结束后才开始下一对。

先确认未提交的写入对另一方不可见、第二个即时写事务返回 `SQLITE_BUSY`，再验证手动回滚、请求号重复后的整笔回滚及禁止负库存的检查约束。每一笔有效请求都要和按发生顺序记录的逐行事件相符。两位写者必须都成功扣减过。两边各做一次完整性检查，关闭并重开后再核对持久化结果。

[复验摘要](../../../../docs/gate/evidence/sqlite-process.json)按模式与轮次记录结果。`--events` 另输出详细账本、子进程 ID 和最后一件库存的获得者。操作顺序和胜出者会随调度改变。每套 288 笔业务请求中，152 笔成功、136 笔库存不足，8 个库最后均为 0。

## 同一进程内的两套 SQLite

这项补充实验只对脚本创建的临时库执行。它故意复现危险的组合，不接受数据库路径。请勿在真实项目库中尝试。独立进程的实验和这组实验都不计入 618 个数据库测评样本。二者均未测试断电恢复、网络文件系统或高并发吞吐。

在 Linux x86-64、Node.js 24.22.3 上，内置驱动使用 SQLite 3.54.1，`better-sqlite3` 12.6.2 使用 SQLite 3.51.2。两次断网运行各新建 20 个库，[记录](../../../../docs/gate/evidence/sqlite-drivers.json)逐字节一致。

| 顺序 | 观察 |
| --- | --- |
| A 保持 `BEGIN IMMEDIATE`，B 再申请写事务。默认 DELETE 与 WAL 各 4 组 | 同一驱动的 4 组均在 B 处返回 `SQLITE_BUSY`。不同驱动的 4 组均允许 B 再次取得写事务。WAL 仅测取锁、释放与再取锁 |
| DELETE 下 A 提交后 B 再写 | 4 种组合的库存均从 3 变为 1 |
| DELETE 下 A 先扣 1，B 仍用同一驱动 | 两组均拒绝 B 的写事务。A 提交后库存为 2 |
| DELETE 下 A 先扣 1，B 换用另一驱动，开启事务但不写，立即回滚 | 两组都保留了原回滚日志，A 可提交 |
| DELETE 下 A 先扣 1，B 换用另一驱动也写入，先提交或回滚，再由 A 提交 | 两种驱动顺序共 4 组。A 写后存在的回滚日志均在 A 提交前消失。A 提交均报 `disk I/O error`，扩展码为 `SQLITE_IOERR_DELETE_NOENT`（5898）。重新打开库存均为 2，包括 B 回滚、A 报错的情形 |

20 个库重开的 `PRAGMA integrity_check` 全部返回 `ok`。文件结构完整也可能伴随错误的业务结果。收到提交错误时应根据请求号核实实际落账，直接重试可能重复扣减。

SQLite 的[锁协调说明第 2.3 节](https://www.sqlite.org/howtocorrupt.html)指出，同时链接多份 SQLite 时，各自的连接表无法统一协调 POSIX 文件锁。[扩展码 5898](https://www.sqlite.org/rescode.html#ioerr_delete_noent)表示 VFS 删除目标文件时文件已不存在。现象与此机制一致。早期探索只保留了通用错误文本，缺少 SQL 顺序和扩展码，无法确认与这次复现的根因完全相同。建议同一进程对同一文件使用一份 SQLite 实现。必须并用不同实现时，隔离进程并在目标文件系统验证互斥、回滚与幂等。

沿用上文可信的 `driver` 与 `dir`。比较归档时请使用相同环境。单独执行脚本时即使退出 0，仍应检查输出中实际观测到的锁与提交结果。

```sh
log=$(mktemp)
unshare -Ucn --pid --fork --mount-proc node "$dir/diagnose.mjs" "$driver" >"$log"
cmp "$log" docs/gate/evidence/sqlite-drivers.json
```

## Drizzle 的写入与独立复核

原生复核曾在同一进程里混用两套 SQLite 访问同一测试文件，读写按顺序执行。这一轮把写入、库存观察和归档观察改为同一驱动的不同连接，并校验引擎版本一致。内置与原生驱动分别运行 69 个基础样例和 15 个补充样例。内置结果完全相同，原生两份报告只有观察端版本从 3.54.1 改为 3.51.2。SQL、触发器、余额、门禁结论和定位均未改变。

在已[准备依赖](../../../../docs/gate/release.md#准备依赖)的源码仓运行。可选预加载脚本让原生复核的控制进程与工作进程在尝试加载 `node:sqlite` 时立即失败。只对下方原生命令使用该脚本。

```sh
unshare -Ucn --pid --fork --mount-proc npm run test:drizzle
NODE_OPTIONS="--require=\"$PWD/$dir/only-native.cjs\"" \
  unshare -Ucn --pid --fork --mount-proc node compiler/test/drizzle-runtime.mjs --native "$driver"
cmp output/boundary/drizzle-native.json docs/gate/evidence/drizzle-native.json
cmp output/boundary/drizzle-audit-native.json docs/gate/evidence/drizzle-audit-native.json
```
