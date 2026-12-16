# Saleor 变更交接单

快照 `b53cd6818e1bfa31037f27285a248bd89aa1dd06`

补丁 SHA-256 `3fd81e1e2aa45577912f5609d486ca0c0c0172f8848c158d9cfd665b40c95d60`

共 1 个片段。业务说明 0 个，辅助改动 0 个，待确认 1 个。

**名称边界已实测。** 其他行为和人工说明仍需复核。

## 已有实验 · productCreate · Product.name

在 PostgreSQL 15.20 上对照 GraphQL 响应和实际写入结果，记录时间为 2026-12-16T06:04:56.825094+00:00。
模型上限 250 → 120，数据库列上限 250 → 250。实验模拟了商品创建通知，未覆盖已有长名称、更新商品或外部订阅方。

| 输入 | 修改前 | 修改后 |
| --- | --- | --- |
| 省略名称 | REQUIRED | REQUIRED |
| null | REQUIRED | REQUIRED |
| 空字符串 | REQUIRED | REQUIRED |
| 单个空格 | 已写入 | 已写入 |
| 单个空格，自动生成 slug | 已写入 | 已写入 |
| 1 个字 | 已写入 | 已写入 |
| 119 个字 | 已写入 | 已写入 |
| 120 个字 | 已写入 | 已写入 |
| 121 个字 | 已写入 | INVALID |
| 249 个字 | 已写入 | INVALID |
| 250 个字 | 已写入 | INVALID |
| 251 个字 | INVALID | INVALID |

完整记录见项目包中的 `vendor/saleor-name-proof.json`。只对上述快照与补丁有效。

## 发布商品

创建商品资料，设置销售渠道与上架状态。

### 第 1 步 · 填写商品资料

- 待确认的源码位置 · 片段 1 · saleor/product/models\.py · 旧 L184 → 新 L184

### 第 2 步 · 保存商品与属性

- 待确认的源码位置 · 片段 1 · saleor/product/models\.py · 旧 L184 → 新 L184

## 关联定义与复核建议

下列检查来自固定版本。请在变更后的代码中重新执行。

- saleor/product/models\.py L187 · Product\.name → 发布商品 / 填写商品资料、发布商品 / 保存商品与属性
  - max\_length · 250 → 120
- saleor/product/models\.py L187 · 资料校验失败 · 名称的长度上限 → 发布商品 / 填写商品资料
  - 触发条件 无效 · 字段校验拒绝输入

建议复跑的原仓库用例

```sh
uv run pytest --reuse-db saleor/graphql/product/tests/mutations/test_product_create.py::test_create_product
uv run pytest --reuse-db saleor/graphql/product/tests/mutations/test_product_create.py::test_product_create_without_product_type
uv run pytest --reuse-db saleor/graphql/product/tests/mutations/test_product_create.py::test_create_product_invalid_product_attributes
uv run pytest --reuse-db saleor/tests/e2e/product/test_create_simple_product.py::test_should_create_simple_product_core_0302
uv run pytest --reuse-db saleor/graphql/product/tests/mutations/test_product_channel_listing_update.py::test_product_channel_listing_update_trigger_webhook_product_updated
```

- [ ] 核对迁移、已有数据与新旧接口兼容性。


## 待确认片段

- 片段 1 · saleor/product/models\.py · 旧 L184 → 新 L184 · 核对存量数据、迁移方案和其他调用方。

## 交接时复核

- [ ] 核对补丁和快照指纹。
- [ ] 检查共享调用、失败分支与未定位片段。
- [ ] 在目标版本重跑对应检查并记录结果。
