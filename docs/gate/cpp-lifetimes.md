# C++ 生命周期与库存门禁

```cpp
struct Worker {
    int sku, qty;
    ~Worker() { inventory::Hold(sku, qty); }
};

bool Checkout(int sku, int qty) {
    Worker x{sku, qty};
    return true;
}
```

订单代码没有直接调用库存函数，离开作用域时却会改动余额。订单传入 −2 件时，公开入口 `Reserve` 应拒绝请求。上例实际调用内部函数 `Hold`，余额会从 9 件增加到 11 件。[同源用例](../../compiler/test/lifetime-cases.mjs)中的 `localDestructor` 将 `Worker` 放在库存模块。门禁在 `src/orders/checkout.cpp:4:12` 报告 `PRIVATE_ENTRY`，导航可沿 `Checkout → Worker::~Worker → Hold → Stock` 回溯。

## 证据与边界

- [libclang 适配器](../../compiler/adapters/extra/clang_lifetime.py)使用 Clang 选中的构造函数、实际定义及 USR 区分重载和模板特化。按翻译单元最多额外遍历 256 个有函数体的具体特化。只有模板模式、缺失定义或超出预算且找不到目标时保留 `UNRESOLVED`。构造与析构函数不自动加入公开入口。
- 对具名值对象和直接物化的临时对象，析构边锚定在创建对象的声明或表达式上。该位置用于查找源码，不表示实际执行时间或调用次数。直接 `delete` 和显式析构保留各自位置。引用本身、`extern` 声明、`sizeof` 和 `noexcept` 的未求值表达式不创建额外析构边。
- 稳定绑定到单个普通 `new` 对象的指针可确定具体类。虚析构目标可变或分支不一致时要求复核。对无法从 CIndex 直接观察到的有副作用的成员默认值、隐式基类构造及成员清理，同样给出复核位置。不会把模板模式当作具体析构调用。
- 分析只覆盖选择的构建条件。没有完整模拟异常展开、动态装载、库内定制释放器、任意 placement new 复用存储，或各 ABI 下的所有实参复制与销毁。`UNRESOLVED` 会阻断门禁，仍可能存在 CIndex 未暴露的行为。[边界测试](../../compiler/test/lifetime.test.mjs)还验证了删去宏构建分支的 PR 仍需审批，旧违规仍然生效。

## 复验

按[安装指南](interop.md#运行与复验)准备依赖。从受信检出运行下列命令。运行时对照会调用本机 `c++` 编译并执行固定样例，仅在可信测试环境运行。门禁和[静态测评](../../compiler/eval/lifetimes.mjs)均不执行被检项目。

```sh
node --test compiler/test/lifetime.test.mjs compiler/test/lifetime-audit.test.mjs
npm run test:lifetimes
python3 -I compiler/test/holdouts.py
```

[运行时测试](../../compiler/test/lifetime-runtime.mjs)对每例从 12 件起连续请求 3 件与 −2 件，核对编译输入、两个返回值、逐次余额、诊断类别与写路径。44 例中 13 例正常放行，13 例确认内部入口调用，18 例证据不足而阻断。固定负数的成员或基类初始化用例会得到 14、16 件。[完整记录](evidence/cpp-lifetime-runtime.json)包含源文件摘要、编译器版本和逐步观测。余额数组按初始值、申请 3 件是否成功、第一次余额、申请 −2 件是否成功、第二次余额排列。`1` 代表函数返回成功。受信运行命令重放并校验 [冻结观测](../../compiler/eval/lifetime-runtime.json)，`eval:check` 从原源码重新计算诊断和调用路径。

[同源旧版对照](evidence/cpp-lifetime-delta.json)中，`ad9058a` 放行了这 44 例，31 个程序实测接受了负数请求。样例专为覆盖曾经漏掉的路径而选，不用于估计外部项目中的误判率。[析构案例截图](evidence/eval-cpp.png)可核对错误请求使余额从 9 回升到 11 的过程。

扩充的 [19 例](../../compiler/test/lifetime-audit-cases.mjs)覆盖数组、默认实参、标准库容器、条件编译和跨翻译单元的匿名命名空间。`contextOff` 和 `contextOn` 分别在两个源文件使用相反的 `ACTIVE` 值。只有后者的订单函数会在离开作用域时调用公开入口。持有元素的容器和定制释放器常需复核，空容器、只涉及类型且不创建实例的模板单独检查。局部未调用的 lambda 体仍可能出现报告，泛型调用和带初始化语句的 `if constexpr` 仍可能留下未解析项。

上游对照只读取锁定的 zlib 1.3.1 源码。`zfstream.cc` 的六处流缓冲区构造及 `zfstream.h:464:10` 的 `gzomanip2<int, int>` 模板特化均产生调用边。`zfstream.h:459` 的间接成员调用仍待复核。扫描结果保存在 `output/holdout-native/report.json`。
