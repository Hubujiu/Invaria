# 库存写入纵切验收

> 历史阶段记录，保留原测试口径。当前版本请以[验收总表](verification.md)和[语言范围](interop.md)为准。

[16 语与跨语言验收](interop.md) · [五语与混合项目验收](multilingual.md#五语验收) · [独立读取器说明](multilingual.md#运行)

**五个核心场景全部达到预期。** 使用随附的 [12 文件 TypeScript 样例](../../examples/market/src)，从空索引创建带固定时间和标签的本地 Git 提交。业务取材于工作区的 Orbit Shop，覆盖可售量、重复提交、取消退回和支付准入。这是可执行的独立样例，未将历史项目或第三方仓库的全量行为计入成绩。

[一键复验与 CI 设置](README.md) · [Git 历史](evidence/market.bundle) · [机器记录与 SHA-256](evidence/report.json) · [命令日志](evidence/acceptance.txt) · [单元测试](evidence/unit.txt) · [浏览器记录](evidence/browser.json)

| 场景 | Git 标签与命令 | 实际退出码 | 可核对的证据 |
| --- | --- | ---: | --- |
| 正常调用 | check good | 0 | checkout.ts 第 7 行调用 reserve，经 hold 到 balance.ts 第 10 行 |
| 绕过所有者 | pr good → bad | 1 | 新增 OWNER_WRITE，src/orders/checkout.ts 第 9 行第 17 列 |
| 修复 | pr bad → fixed | 0 | 修复 1 项，重新走公开入口 |
| 无法确定 | check unknown | 1 | 动态选择 set 或 delete，UNCERTAIN，checkout.ts 第 8 行第 3 列 |
| 仅放宽规则 | pr bad → relaxed | 1 | Git 只改 invaria.json。把订单和门店并入所有者后候选诊断为 0，基线保留原违规 ID，同时 requiresApproval 为 true |
| 无违规、规则改动 | pr good → review | 3 | 仍需独立审批，未自动通过 |
| 同一导入增加写入 | check same-import | 1 | 商品目录原有的 get 保持合法，新增 set 在 catalog/index.ts 第 6 行被拦截 |

## 确定性与证据

Node 24.22.3，TypeScript 5.9.3。[验收程序](../../compiler/test/accept.mjs) 每组启动两个独立 CLI 进程，第一次正常执行，第二次用 Linux `unshare -Urn` 进入无外网接口的网络命名空间。14 组命令均比较完整 stdout、空 stderr 和退出码。八组构建还逐一比较 model.json、index.html 的 SHA-256。结果全部相同。从 bundle 另行克隆并重跑 good → bad、bad → relaxed，JSON 和 HTML 同样一致。

- 35 项门禁自动化测试全部通过，含实际运行样例的预占和退回、别名、转导出、动态访问、私有入口、陈旧模型、规则删除和合并对象。样例库存使用进程内同步 Map，没有验证数据库事务隔离。
- [组合回归](evidence/regression.txt) 448 项全部通过，零跳过，包含上述 35 项。旧解析器使用 Python 3.12.14、Go 1.26.12 与锁定的 Tree-sitter 轮子。按注册表核验并准备了 [22 份冻结源码](evidence/http-fixtures.txt)，仅用于历史 HTTP 断言。首次全仓隔离重跑时，映射为 root 的 SQLite WAL 元数据检查和无法连接本地预览的旧测试失败。最终使用 `unshare -Ucn --keep-caps` 保留普通用户，仅开启网络命名空间内的回环设备，撤销额外能力后执行 `npm test`，未连接外网。未改动历史测试或解析器。
- 多语言专用测试独立执行，另含 5 项示例运行和 12 项适配器与合并对象测试，详见 [日志](evidence/multi-acceptance.txt)。
- actionlint 1.7.12 校验工作流通过。[本地 CI 测试](../../compiler/test/ci.test.mjs) 生成五次真实 Git 合并，候选提交改写 CLI 也无法让它执行。GitHub 托管作业和外部审核人设置未在远端运行。
- Chromium 156.0.8078.79 离线加载生成的 HTML。12 项浏览器断言通过，覆盖模块搜索、关系与源码下钻、PR 差异、审批、缩放和多种视口，无页面错误及网络请求。

## 折叠与上下文

TypeChecker 解析出 21 个项目内调用点。13 个模块内部调用在全景全部折叠，8 个跨模块调用和 4 个受保护读写点按模块对聚合为 6 条连线。**内部折叠率为 13/13**，不代表全仓代码或全部边减少 100%。点击关系或进入源码仍可追到内部实现。

| 同一 good 提交的上下文 | 带源码片段的文件 | o200k_base Token | 相对全读减少 |
| --- | ---: | ---: | ---: |
| 全部 src 文件 | 12 | 1,452 | — |
| [预占导航](evidence/route.txt) | 3 | 189 | 87.0% |
| [取消导航](evidence/release.txt) | 3 | 139 | 90.4% |

用 gpt-tokenizer 3.4.0 本地分词。全读按路径排序，统计路径、换行和每份完整源码。导航统计 CLI 全部输出，包含约束、地址、调用、入口、写入证据。文件数按实际返回的源码片段去重，只提到路径不算读取正文。两条路径都减少 75% 的源码文件阅读。这里量的是送入 Agent 的上下文，编译器仍扫描全部源码。没有以模型答题或真实计费推断效果。[违规时的导航输出](evidence/repair.txt) 同时给出违规行和应走的入口。

解说从 good 的 6 项有效变为 bad 的 4 项待复核。受影响模块的旧解说正文没有进入地图。修复后全部恢复。仅改变一个模块的内部注释时，单元测试确认仅该模块过期。PR 修改解说摘要也不能让基线解说自动变为有效。

## 实际渲染

[源码行](evidence/source.png) · [仅改规则](evidence/policy.png) · [手机纵向地图](evidence/mobile.png)

![系统全景和库存入口](evidence/map.png)

![订单绕开所有者和第九行差异](evidence/pr.png)
