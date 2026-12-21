# TypeScript 和 JavaScript 分派证据

业务调用 `Reserve(n)` 先校验数量。某些公开工厂还能返回带私有写入方法的对象。允许调用工厂，不代表允许调用返回对象上的所有方法。订单模块执行 `p.units=n` 时，实际写入可能发生在库存模块的 setter 中。此时 `PRIVATE_ENTRY` 指向订单中的赋值，地图中的调用边指向 setter 声明。直接调用库存 Map 的绑定写方法则产生 `OWNER_WRITE`。

## 证据与边界

- 适配器按 TypeScript Compiler API 解析实际声明，只在标准库身份、接收者和方法均可证明时确认转发。可识别同一实例的只读别名、继承和覆写、`Reflect.apply`、`Reflect.get`、`Function.bind`、字面量对象方法和部分参数绑定。调用点与绑定点分别保留，包装函数中的调用归属该包装函数。
- 可追踪通过直接读写、可选链、解构、`Reflect.get/set` 和简单 `Object.assign` 触发的访问器。复合赋值在同一行产生读取和设置两条边。普通字段同名不会推断出访问器。
- `const {charged:fee}=p`、`({charged:fee}=p)` 和 `function collect({charged:fee})` 都会读取传入对象的 `charged`。默认值不跳过原属性的读取。剩余属性只复制未明确提取的、可枚举的自有属性，因此不会触发类原型上的 getter。
- 函数形参只沿已经解析的调用查找实参，可经过只读别名、直接转发、绑定的前置参数和字面量参数列表。门禁定位到执行读取的形参。多个调用均指向同一 getter 时合并成一条边，不同目标或普通字段与 getter 混用时保留复核。每次实参追踪最多展开 64 步，循环转发和超出预算的来源无法确证时不生成调用边。
- 嵌套对象解构可沿稳定字面量中的直接字段和简写字段追踪来源。若接收者可能变化，或无法确定默认值是否被选用，有项目访问器证据时保留复核。数组解构、任意参数转换、隐式框架回调、任意属性描述符和外部注入的值不在该证明范围内。
- 若已发现项目方法或访问器的证据，但接收者不同、方法被替换、键值不确定或句柄逸出，进入 `UNRESOLVED` 复核。类型断言不能单独证明运行时身份。受保护 Map 的 `set` 返回值若继续逸出，仍保留 `UNCERTAIN`。
- 绑定追踪最多经过 24 层单次使用的常量别名。接收者构造最多考察 16 个候选。同名方法或访问器发生替换时，可能连带其他对象进入复核。分析不模拟任意 Proxy、原型链改写、运行时注入和外部框架生成的代码。完全缺失项目声明及来源证据的动态操作仍可能漏检。
- 诊断表达源码可能触达的边界，不保证某个分支必定执行、调用成功或最终提交。余额只证明下列固定样本在给定输入下的实际行为。

## 对照一笔库存变化

[TypeScript 订单第 109 行](evidence/eval-typescript.png)把属性 `units` 设为输入值。工厂虽然是公开入口，`set units` 仍是库存内部方法。静态判定在 `Reflect.set` 处报告 `PRIVATE_ENTRY`，运行时库存从 12 变成 3，再变成 −2。[JavaScript 对照](evidence/eval-javascript.png)可以核对相同输入。看板支持在两个程序间直接跳转。

## 复测

[同源样本](../../compiler/test/ts-dispatch-cases.mjs)包含 TypeScript 和 JavaScript 各 112 项。每种语言按 58 项分派、24 项声明与赋值解构、30 项形参解构分别校验源码摘要。每项初始库存 12，依次传入 3 和 −2，记录两次调用后的余额。正常入口测得 `[9,9]`，绕过数量校验直接扣减测得 `[9,11]`，重复两次直接扣减测得 `[6,10]`，只读查询测得 `[12,12]`。

[独立执行对照](evidence/ts-dispatch-comparison.json)另将每项单独送入基线和新适配器，保留两个 import、库存模块和账本，订单文件中其他样本用空行替代。这样可以独立检查各自退出码，避免同组中一个违规掩盖其他绕过。按样本计数，复合赋值即使产生两条诊断也只计一次。

| 分派样本 116 项 | 正确通过 | 确定越界 | 需复核并阻断 | 实际越界却放行 | 合规却阻断 |
| --- | ---: | ---: | ---: | ---: | ---: |
| `64cace9` | 2 | 6 | 60 | 40 | 8 |
| 本轮 | 10 | 82 | 24 | 0 | 0 |

确定越界包括 74 项私有入口调用和 8 项直接写入。24 项保留复核，均未虚构目标。样本针对已知缺口构造，TS 和 JS 是成对的等价用例，结果不能外推至其他仓库的召回率。

新增的 `assignmentNamed` 在 `95cab9f` 上漏放。运行时，属性 `charged` 的 getter 每读一次就扣减 1 件，余额依次为 `[11,10]`。现在两种语言均在第 10 行第 5 列标记 `PRIVATE_ENTRY`，并指向库存模块第 9 行的 getter。相同键名的普通对象保持通过。

| 解构样本 48 项 | 正确通过 | 确定越界 | 需复核并阻断 | 实际越界却放行 | 合规却阻断 |
| --- | ---: | ---: | ---: | ---: | ---: |
| `95cab9f` | 10 | 8 | 2 | 26 | 2 |
| 本轮 | 12 | 30 | 6 | 0 | 0 |

形参样本 `paramDirect` 使用普通结构类型。传入 `Open()` 后，函数体执行之前的参数读取就触发扣减，实际余额为 `[11,10]`。TypeScript 在第 4 行第 21 列、JavaScript 在第 4 行第 58 列报告 `PRIVATE_ENTRY`，两者均指向库存模块第 9 行。改传普通对象后余额保持 `[12,12]`。`paramDifferent` 传入两个不同实现，余额为 `[10,8]`，静态结论保留 `UNRESOLVED`。

同名函数的参数类型可以完全一致。`paramPlain` 传普通对象，余额始终是 12。`paramChoice` 按请求在两个对象之间选择，实测为 `[11,11]`。对后者，静态分析只给出 `UNRESOLVED`，不把某一次的实际选择固定为调用边。[60 个案例逐项对照](evidence/ts-params-comparison.json)包含隔离源码摘要、余额、前后诊断和调用位置。[原 164 项回放](evidence/ts-params-delta.json)单列保留项和新增项。

看板中搜索 `paramRest` 可以看到形参 `...copy`。同一行列会调用 `get charged` 和 `get units` 两个访问器。源码只高亮一次形参，同时显示两条 `PRIVATE_ENTRY` 诊断，并分别高亮两个方法的定义。

| 形参样本 60 项 | 正确通过 | 确定越界 | 需复核并阻断 | 实际越界却放行 | 合规却阻断 |
| --- | ---: | ---: | ---: | ---: | ---: |
| `ef02688` | 12 | 0 | 0 | 48 | 0 |
| 本轮 | 12 | 38 | 10 | 0 | 0 |

[静态评测](../../compiler/eval/ts-dispatch.mjs)只编译固定源码并读取[实测归档](../../compiler/eval/ts-dispatch-runtime.json)。每条记录绑定该语言整组三个模块的源码 SHA-256、具体函数行区间、调用或访问证据、门禁位置以及两次余额。检查和 PR 比较均不执行被分析仓库的代码。

```sh
node --input-type=module -e 'import {tsDispatch} from "./compiler/eval/ts-dispatch.mjs"; tsDispatch((id,row)=>console.log(id,JSON.stringify(row)))'
```

[重放器](../../compiler/test/ts-dispatch-runtime.mjs)只使用仓库自带的固定样本，拒绝额外命令行参数。它在临时目录使用严格类型检查和 `checkJs` 发射模块，并在独立 Node 进程中执行。重放命令应从受信工具版本运行。归档使用 TypeScript 5.9.3 和 Node v24.22.3。其他 Node 版本请用回归测试比对余额及源码摘要，原样字节比较还会检查 Node 版本。

```sh
node --test --test-concurrency=1 compiler/test/ts-dispatch.mjs
node compiler/test/ts-dispatch-runtime.mjs > /tmp/invaria-ts-dispatch.json
cmp /tmp/invaria-ts-dispatch.json compiler/eval/ts-dispatch-runtime.json
```
