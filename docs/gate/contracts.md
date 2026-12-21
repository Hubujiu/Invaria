# 入口契约与业务验证

库存所有权只约束谁能写、调用者应走哪个入口。删除重复订单检查时，库存中心仍然走原来的写入路径。要防止同一订单重复扣减，可以为入口增加可核对的测试。

## 用库存案例重放

在可信源码根目录执行下面的命令。演示从空 Git 仓库创建各个变体，双跑 CLI。它仅运行本项目内固定的演示测试。

```sh
npm run demo:contracts
npm run test:map:contracts
node compiler/cli.mjs find '同一订单重试' --model output/contracts/good/model.json
node compiler/cli.mjs route stock reserve --model output/contracts/good/model.json
node compiler/cli.mjs changes --model output/contracts/helper/model.json
```

最后一条命令输出受影响的调用者和应重跑的测试，保留原 PR 退出码 1。打开 `output/contracts/retry/index.html` 可以查看失败断言和删除的重试保护。`output/contracts/report.json` 与 `contracts.bundle` 留下场景和 Git 对照。

| 独立变体 | 初始 → 首次预留 → 重试 → 释放后 | 受信门禁 |
| --- | --- | --- |
| 正常订单 | 12 → 9 → 9 → 12 | 通过 |
| 删除重试保护 | 12 → 9 → 6 → 9 | TEST_FAILED |
| 只改凭证辅助函数 | 12 → 9 → 6 → 4 | TEST_FAILED |
| 仅改变受信测试说明并且新旧测试都通过 | 12 → 9 → 9 → 12 | 独立审批 |
| 修改源码后没有对应的有效回执 | 无可用观测 | TEST_REQUIRED |

## 给公开入口增加约束

下面是对 [商店规则](../../examples/market/invaria.json) 的可选增量。用 `invaria contracts --root DIR` 查询声明和待验证的内容摘要。`signature` 必须匹配适配器实际返回的字符串。请替换示例中的公钥占位符。仅固定声明时可删去 `verify`，仅要求测试时可删去 `signature`。

```json
{
  "dependencies": {
    "orderLedger": { "from": ["orders"], "deny": ["ledger"] }
  },
  "layers": [["store"], ["orders", "catalog"], ["inventory", "payments"], ["ledger"]],
  "acyclic": true,
  "contracts": {
    "retry": {
      "entity": "stock", "entry": "reserve",
      "signature": "(id: string, sku: string, qty: number): boolean",
      "verify": {
        "intent": "同一订单重试只扣一次，数量冲突应拒绝，释放只退一次。",
        "test": "invaria.tests/retry.mjs",
        "assertions": ["initial", "idempotent", "mismatch", "restore"],
        "key": "<受信 Ed25519 公钥的 SPKI DER 标准 Base64>"
      }
    }
  }
}
```

- `dependencies` 可以用 `only` 做允许列表，或用 `deny` 禁止特定依赖。`only: []` 表示拒绝所有跨模块依赖。计算使用已解析的导入、调用、引用与状态访问，包含类型导入。`layers` 从上到下列出所有模块，同层允许依赖。`acyclic` 按强连通分量给出一条可复查环路。它们只约束当前源码事实中能解析的依赖。
- `signatureKind` 在符号上区分 `typed` 和 `syntax`。前者取编译器提供的类型，后者比较语法声明。形参改名、类型推断或工具链变更都可能触发差异。缺少声明会出现 `SIGNATURE_UNKNOWN`。这项核验不保证 ABI 兼容，也不验证函数行为。
- 测试输入放在受保护的 `invaria.tests/`，与被分析源码隔离。规则、测试、受信公钥和分析设置的改动都要走独立审阅。`pr` 按基线的权限、测试和分析配置判断候选源码，另展示提案结果。仅删除测试要求无法消掉基线失败。

## 接入受信验证作业

1. 可信作业用基线工具、基线规范和固定分析范围生成 `contracts` 清单。测试提交必须与清单对应。对于改动测试或规则的 PR，基线和提案分别取证。根据组织的信任边界固定运行时和依赖。
2. 在无密钥、禁网、资源受限且可丢弃的独立环境运行审阅过的测试。测试控制器自行观测业务结果。例如直接读取执行前后数据库状态。不要将候选代码的自报成功当作可信结果。示例使用固定样例重放，不提供运行任意不可信代码的托管沙箱。
3. 将控制器的结果和受信清单传给独立签名作业。下面的脚本只检查输入、断言完整性、公钥和主体一致性，不启动被测程序。`observed.json` 含 `contract`、`subject`、`results`，后者是以断言名为键、值为 `pass` 或 `fail` 的对象。私钥由受保护环境通过文件描述符 3 提供，禁止放入仓库或交给 PR 作业。

```sh
node integrations/verifier/sign.mjs manifest.json observed.json 3< "$VERIFIER_KEY" > receipt.json
```

4. 将各主体的回执键值合并进项目根目录的 `invaria.proofs.json`，保留仍需核对的主体。对将要提交的确切内容重新检查。回执中的结果顺序与规范中的断言顺序一致。缺失、跳过、签名无效和断言失败均阻断。

`subject` 绑定所选源码的全部路径及内容、扫描根、可信测试集、规则原文、分析配置和契约名。注释、格式或无关源码变更后也须重新验证。解说和回执本身不参与，避免循环。范围外的依赖、网络服务和生产数据不在此身份内。签名只能说明受信方对这些输入签发了结果，可信程度取决于隔离、工件传递、断言设计和密钥管理。
