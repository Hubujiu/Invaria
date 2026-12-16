# Saleor 变更交接单

本次关注 [saleor/warehouse/management.py](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/warehouse/management.py)。

索引版本为 `b53cd6818e1bfa31037f27285a248bd89aa1dd06`。在 2 层内反向查找 Python 导入，跳过显式 TYPE_CHECKING 分支。

## 建议先读

### 接口路径

1. [saleor/graphql/checkout/mutations/checkout_complete.py#L13](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/graphql/checkout/mutations/checkout_complete.py#L13) 导入下一文件。
   `from ....checkout.complete_checkout import complete_checkout`
2. [saleor/checkout/complete_checkout.py#L71](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/checkout/complete_checkout.py#L71) 导入下一文件。
   `from ..warehouse.management import allocate_preorders, allocate_stocks`
3. [saleor/warehouse/management.py](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/warehouse/management.py) 是目标文件。

### 测试路径

1. [saleor/warehouse/tests/test_stock_management.py#L12](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/warehouse/tests/test_stock_management.py#L12) 导入下一文件。
   `from ..management import (`
2. [saleor/warehouse/management.py](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/warehouse/management.py) 是目标文件。

### 导入方路径

1. [saleor/checkout/complete_checkout.py#L71](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/checkout/complete_checkout.py#L71) 导入下一文件。
   `from ..warehouse.management import allocate_preorders, allocate_stocks`
2. [saleor/warehouse/management.py](https://github.com/saleor/saleor/blob/b53cd6818e1bfa31037f27285a248bd89aa1dd06/saleor/warehouse/management.py) 是目标文件。

## 修改前后要核对

- [ ] 在实际使用位置确认 management.py 的行为、调用条件和异常分支。
- [ ] 核对断言，新增能复现风险的测试，并在修复前后运行。
- [ ] 记录提交、输入、运行命令与输出。检查标准变化需要单独复核。

这些路径只表示静态导入。本交接单未运行 Saleor 测试，也无法排除其他影响。
