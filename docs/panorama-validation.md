# 全景验收记录 · 2026-12-17

两个项目分别从没有任何索引的目录开始，仅传仓库和版本。先生成静态全景，再由本次会话的 Agent 分批查询索引、返回结构化标注，最后附加真实 PR。目标仓库没有运行。没有把已有业务图、评审答案、PR 标题或评论送入分析器。盲测选用 TinyDB，选版本时只取 PR 编号、提交和变更规模。

| 验收内容 | SCAU-Link | TinyDB |
| --- | ---: | ---: |
| 固定版本 | [32a153e](https://github.com/Hubujiu/SCAU-Link/tree/32a153e0bf6a9fd70e7a3acee5d1962c924c5514) | [c5d602a](https://github.com/msiemens/tinydb/tree/c5d602a24805188c891c7ca4f2a813e798045bbc) |
| 收录文件，含说明、清单和测试 | 128 | 24 |
| 实体 / 动作 / 入口 / 事件 | 767 / 1,212 / 47 / 7,924 | 64 / 355 / 64 / 302 |
| 程序源码分组 | 44 | 72 |
| Agent 归纳的主要能力 | 9 | 9 |
| Agent 命名的实体 / 动作 | 14 / 12 | 8 / 14 |
| 构建 / 语法 / 静态候选关系 | 170 / 18,860 / 7,881 | 0 / 1,436 / 231 |
| 未绑定调用或访问记录 | 17,751 | 1,734 |
| 解析提示 | 88 | 0 |

计数包含测试和工具。入口包括公开 API、测试入口和导出候选。未绑定记录包含标准库、外部库、动态接收者、别名和不能确认的修改操作。未收录的资产与第三方目录单独计数。以上数据没有提供全仓执行覆盖率。

两次应用 Agent 标注前后分别逐字段比较了 `graph.json`，差异仅在 `view`。Agent 还给出了有出处的用途和角色。它不能添加调用、改变读写或注入执行记录。两个仓库的浅取固定对象与完整历史扫描生成了相同的纯静态 HTML。用 [verify.py](../panorama/verify.py) 从本地 Git 对象重建冷启动报告、带标注报告和 PR 对照，逐字节比较通过。它复用被检查的标注文本，验证出处和输出一致性，不能证明自然语言解释正确。

## SCAU-Link

先读全景再打开“入口与边界”。可执行目标为 `scau-auth`、`scau-update`、`scau-link`。另识别 38 个测试或夹具目标，含脚本注册。CMake 声明的链接关系与 Cargo 的 `scau-nsh` 静态库独立展示。宿主位于 [host.cpp:543](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/nsh/host.cpp#L543)，在第 569 行调用 [lib.rs:839](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/nsh/src/lib.rs#L839) 的同名导出。5 处 FFI 关系均按静态候选展示，未验证链接器、ABI 和运行顺序。

选择“查看与筛选日志”。沿界面提交、宿主分派、后台读取、过滤和结果处理下钻，点击动作可以核对代码。重点包括 [读取代次检查与失败返回](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/backend.cpp#L1203-L1238) 和 [筛选与有界堆](https://github.com/Hubujiu/SCAU-Link/blob/32a153e0bf6a9fd70e7a3acee5d1962c924c5514/src/desktop/logs.cpp#L179-L198)。虚拟实体“一次日志读取请求”只引用 `Backend.load_logs` 的 `query` 和 `request`。从 `LogRecord` 可反查筛选日志和解析本地记录。异步回调、实际调度、缓存别名写入仍需核对。

## TinyDB

打开“插入单条文档”，点“下一个文档编号”。`Table._next_id` 有 8 处直接写入和 3 处直接读取。`Table.insert` 和批量插入的局部更新函数都静态指向 [Table._get_next_id](https://github.com/msiemens/tinydb/blob/c5d602a24805188c891c7ca4f2a813e798045bbc/tinydb/table.py#L750)，构成统一入口候选。初始化、显式编号及清空表仍有直接赋值。另有 `upsert → insert` 间接候选。可查看 `Table._query_cache` 的未确认访问，方法名本身不足以证明修改。反查再返回全景能恢复搜索、展开项和滚动位置。

[PR #660](https://github.com/msiemens/tinydb/pull/660/files) 的固定 base 与 merge-base 均为 `811910ccf6eeb84a76bf5fdd8ce36800737edf22`，head 为 `c5d602a24805188c891c7ca4f2a813e798045bbc`。共 82 行新增、16 行删除。43 行直接落在生产定义内，其中 6 行位于新增定义，2 行位于删除定义，35 行位于两侧同名定义。其余 55 行包含测试文件 43 行和生产文件的导入、空行等 12 行。

从“构造字段查询条件”进入 `Query.__getattr__`，点回原始 diff。也可以先打开 PR 选择 [新增的第 211 行](https://github.com/msiemens/tinydb/blob/c5d602a24805188c891c7ca4f2a813e798045bbc/tinydb/queries.py#L211)。这段新增判断拒绝把特殊方法名当成查询字段。`__getitem__` 改为直接调用提取出的 `_path_query`。图中分别列出直接定义、可能受影响的实体与调用者、无功能映射的测试。未据此断言测试或实际应用的运行结果。

## 测试

- Node.js 24 完整回归 413 项通过，0 失败，0 跳过。使用 TypeScript 5.9.3、Go 1.24.5、Python 3.12、固定的解析器和六个按哈希核对的外部源码样本。没有可选工具或样本时旧测试会跳过相应项。
- 新增 8 组 Python 契约测试，覆盖固定提交、共享写入、未知接收者、伪造引用、虚拟参数、批次接口、跨语言绑定、变量遮蔽和 PR 行映射。
- Chromium 浏览器验收覆盖两份实际 HTML、桌面和 390 像素窄屏、双向导航、相同 diff 行往返及本地表单附加 PR。云浏览器禁止 `file://`，浏览器测试在本机临时 HTTP 服务上加载同一份独立 HTML。
- 原有 `npm run build`、`npm run atlas:check`、完整图纸逐字节重建及独立阅读器打包通过。完整图纸使用 everystate 0.4.12。

复现方式见 [运行指南](panorama.md)。
