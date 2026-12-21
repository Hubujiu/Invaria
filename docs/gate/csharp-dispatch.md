# C# 反射与委托

库存案例里的 `Inventory.Reserve` 拒绝负数，`Inventory.Hold` 不做这项检查。对同一份 12 件的库存，先请求 3 件，再请求 −2 件，公开入口会留下 9 件，直接调用内部方法会留下 11 件。

## 从调用点核对证据

[固定探针](../../compiler/test/csharp-cases.mjs)复用 [C# 示例](../../examples/polyglot/csharp/)的库存、所有者和架构声明。每个方法分别传入两组接收者，每组开始时恢复库存。以下行列对应生成的 `src/orders/Orders.cs`。

| 探针 | 位置 | 实际结果 | 静态判定 |
| --- | --- | --- | --- |
| `NameOf` | 18:13 取方法，19:20 调用 | 两组都剩 11 件 | `PRIVATE_ENTRY` 定位到调用点 |
| `BoundChoice` | 142:13 按条件取方法，144:14 调用 | 分别剩 9 和 11 件 | `UNRESOLVED`，同时给出 `Reserve` 与 `Hold` 两个候选 |
| `InjectedMethod` | 63:20 调用外部 `MethodInfo` | 分别剩 9 和 11 件 | `UNRESOLVED`，不能给出封闭候选集 |
| `Widened` | 114:20 调用 | 两组均抛出 `ArgumentException`，仍为 12 件 | `UNRESOLVED`，不能把装箱的 `long` 当作 `int` |
| `Shadow` | 257:41 调用被同名局部委托遮蔽的 `nameof` | 看似选择 `Reserve`，实际都剩 11 件 | `UNRESOLVED`，没有确定调用边 |

[核对两次选择的页面](evidence/eval-csharp.png)显示方法查找与委托调用的两处高亮。左栏列出两种输入的实测余额。右栏保留所有候选，其中只有 `Reserve` 在公开列表中。编辑规则改变候选可见性时，静态不确定性仍然保留。

同一组 60 个方法在 `64cace9` 的解析器上有 14 个开放调用未报问题。新版把这些调用全部交给审阅，另外确认了 12 个原先无法判定的公开调用和 12 个内部调用。合计 13 个公开入口通过、13 个内部调用违规、34 个方法需要审阅。5 个方法给出有限候选。候选可在 `impact --possible` 查看，`refs` 仅列确定调用。

[新旧事实对照](evidence/csharp-delta.json)中，更新后 13 个放行、13 个确认调用内部方法、34 个待复核。5 组已定位有限候选，仍需运行时输入才能确定调用目标。

## 离线复核

`node compiler/eval/csharp.mjs` 只做静态编译，并核对[运行记录](../../compiler/eval/csharp-runtime.json)中的源文件与驱动摘要、方法顺序、返回值、异常和每次余额。`node --test compiler/test/csharp.mjs` 另查 PR 修复、候选导航、嵌套写入及证据过期。这两条命令和正式门禁都不依赖 Mono。

已安装 `mcs` 和 `mono` 的受信环境可执行 `node compiler/test/csharp-runtime.mjs --check`。测试驱动只编译仓库固定样例，执行 240 次调用。省略 `--check` 时把实测 JSON 输出到标准输出。驱动不接受待评估仓库或源码路径。已归档的测量使用 Mono 6.12.0.199。

## 适用边界

- 复用 Tree-sitter 的语法树、项目声明和导入表。只确认静态类中的唯一公开静态方法，参数为 `int`、`bool` 或 `string`，并核对委托返回类型。
- 支持 `typeof`、字符串和未被遮蔽的 `nameof`、显式参数类型数组、`BindingFlags.Public | BindingFlags.Static`、`MethodInfo.Invoke`、`CreateDelegate`、`Func` 和 `Action` 方法组。局部句柄需要可验证的初始化及单次使用。
- 变量被改写、参数数组改变、签名不符、传入开放接收者、多播或受支持形式以外的反射调用都不能用来证明所有者路径。语法树无法提供完整的 CLR 类型绑定。外部库生成的委托、任意运行时代码、复杂泛型和依赖注入仍可能缺少足够的类型线索。
