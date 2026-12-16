# Saleor 变更交接单

快照 `b53cd6818e1bfa31037f27285a248bd89aa1dd06`

补丁 SHA-256 `03c145022805fce409f38612c3902ac822483b0f8b4b7cd6108283aeecf98370`

共 2 个片段。业务说明 1 个，辅助改动 1 个，待确认 0 个。

**尚未验证。** 此交接单记录源码位置和人工判断。请复核具体分支与运行证据。

## 检查订单草稿

查询草稿能否转单，返回可用性和错误原因。

### 第 3 步 · 汇总可用库存

- 片段 1 · saleor/warehouse/availability\.py · 旧 L45 → 新 L45 · 修改内部行为 · 输出
- 修改前 两个仓库各有 2 件。按数量去重后查询到 2 件，申请 3 件会被拒绝。
- 修改后 先逐仓计算再求和，查询到 4 件，申请 3 件通过库存判断。

## 草稿转订单

验证草稿与库存，生成正式订单，按配置通知员工。

### 第 3 步 · 汇总可用库存

- 片段 1 · saleor/warehouse/availability\.py · 旧 L45 → 新 L45 · 修改内部行为 · 输出
- 修改前 两个仓库各有 2 件。按数量去重后查询到 2 件，申请 3 件会被拒绝。
- 修改后 先逐仓计算再求和，查询到 4 件，申请 3 件通过库存判断。

## 关联定义与复核建议

下列检查来自固定版本。请在变更后的代码中重新执行。

- saleor/warehouse/tests/test\_stock\_availability\.py L154 · 两个仓库数量相同也要分别累加 · 不等量输入 → 检查订单草稿 / 汇总可用库存、草稿转订单 / 汇总可用库存
- saleor/warehouse/tests/test\_stock\_availability\.py L155 · 两个仓库数量相同也要分别累加 · 等量输入 → 检查订单草稿 / 汇总可用库存、草稿转订单 / 汇总可用库存
- saleor/warehouse/tests/test\_stock\_availability\.py L158 · 两个仓库数量相同也要分别累加 → 检查订单草稿 / 汇总可用库存、草稿转订单 / 汇总可用库存
- saleor/warehouse/tests/test\_stock\_availability\.py L180 · 两个仓库数量相同也要分别累加 · 仓库不同 → 检查订单草稿 / 汇总可用库存、草稿转订单 / 汇总可用库存
- saleor/warehouse/tests/test\_stock\_availability\.py L196 · 两个仓库数量相同也要分别累加 · 可用库存符合预期 → 检查订单草稿 / 汇总可用库存、草稿转订单 / 汇总可用库存
- saleor/warehouse/tests/test\_stock\_availability\.py L197 · 两个仓库数量相同也要分别累加 · 校验不会抛出缺货异常 → 检查订单草稿 / 汇总可用库存、草稿转订单 / 汇总可用库存

建议复跑的原仓库用例

```sh
uv run pytest --reuse-db saleor/warehouse/tests/test_stock_availability.py::test_get_available_quantity_with_equal_quantities_in_different_stocks
```

## 辅助改动

- 片段 2 · saleor/warehouse/tests/test\_stock\_availability\.py · 旧 L148 → 新 L148 · 测试与样例 · 补充多仓库存数量相同与不同的用例，核对汇总与库存校验。

## 交接时复核

- [ ] 核对补丁和快照指纹。
- [ ] 检查共享调用、失败分支与未定位片段。
- [ ] 在目标版本重跑对应检查并记录结果。
