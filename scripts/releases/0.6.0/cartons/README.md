# 四种语言的整箱出库验收

这是对打包后工具的补充验收。脚本从空目录创建一个临时 Git 仓库，有六个提交和四种语言。它不读取 Invaria 内置样例，结果不计入固定的 1,520 项测评。

仓库初始有 49 件商品，订单申请两箱，每箱 6 件。工单模块调用 Python 的 ctypes，Rust 公开入口校验箱数，C++ 把箱数换成件数，C 检查余额并扣减。本次配置只给三个模块目录、一个实体的存储绑定、一个所有者和一个入口。

```json
{
  "modules": {"tickets": "src/tickets", "pick": "src/pick", "counters": "src/counters"},
  "entities": {"units": {"binding": "counters#OnHand", "owner": "pick", "public": ["RequestCartons"]}}
}
```

| 提交 | 实际余额 | 退出码 | 结果 |
| --- | ---: | ---: | --- |
| base | 37 | 0 | `RequestCartons → DispatchFullCases → TakeEaches`，落到 `src/pick/debit.c:5` |
| overdraw | 36 | 1 | 工单多扣 1 件，`OWNER_WRITE` 定位到 `src/tickets/issue.py:12:5` |
| policyOnly | 36 | 1 | 仅修改配置，工单划入所有者。原诊断 `d6447ad1c30d14a6` 仍在，另需审批 |
| repair | 37 | 0 | 退回正常实现，修复的诊断 ID 与原诊断相同 |
| aliased | 36 | 1 | 用 `memoryview` 取得可写别名并多扣 1 件。`UNCERTAIN` 指向存储暴露处 `src/tickets/issue.py:12:23`，需人工复核 |
| reviewOnly | 37 | 3 | 合规版只改边界也须单独审批 |

## 怎么核对

[脚本](cartons.py)只编译和运行脚本内嵌的固定示例。真实门禁只读 Git 对象。使用不同的进程加载共享库，每次从相同的初始库存起步。正常业务效果由实际编译执行验证，门禁不会自行假定每箱有多少件。请先审查源码和工具，不要用这个编译执行脚本去运行未经信任的 PR。

[记录](cartons.json)保留每个提交、真实余额、退出码、诊断位置、审批状态、路由和输出摘要。每个提交都对同一份源码独立检查两次，逐项比较标准输出及六个报告文件。Git 检出目录的编译器和从 npm 归档离线安装的 CLI 重跑结果均一致。初次验证脚本错误地把 `pr.fixed` 的对象列表当作 ID 列表，修正后重新执行了所有用例。

## 从可信源码仓复验

需要 Git、Linux x86-64、CPython 和四种语言的工具链。按[编译器说明](../../../../docs/gate/release.md)安装固定分析依赖。脚本也会直接调用 `cc`、`c++`、`rustc` 和 `nm`。请使用与[记录](cartons.json)相同的工具版本、Git 的 SHA-1 对象格式和 LF 换行来比对完整字节。在本目录执行以下命令。

```sh
set -eu
root=$(git rev-parse --show-toplevel)
run=$(mktemp -d)
python3 -I cartons.py "$root/compiler/cli.mjs" > "$run/replayed.json"
cmp cartons.json "$run/replayed.json"
```

也可传入已安装分析依赖的发行包中的 `compiler/cli.mjs` 路径。脚本把每步进度写到标准错误，标准输出只写一份 JSON。工具版本不同时，先检查分析器版本和逐项结果。请勿用新输出直接替换原记录。
