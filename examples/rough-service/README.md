# 旧设备回收站

收件、估价和领回分属三个小服务。每个服务各声明一条固定路径。它们共用设备编号，代码没有声明跨服务调用。这里只读取路由和处理函数源码，不启动服务，也不需要安装 FastAPI 或 Express。

| 要查的操作 | 注册点 | 检查哪条分支 |
| --- | --- | --- |
| 收件 | [FastAPI](intake/api.py#L20) | 收件人填写设备编号后生成凭据。电池鼓包时应隔离，查找存放区时能拿到地方吗？ |
| 估价 | [Express](charges/api.ts#L18) | 输入负数时拒绝估价，未满 12 个月免单，其余加收 20。 |
| 领回 | [Go net/http](pickup/api.go#L23) | 已领回优先于欠费判断，核对冲突、待缴费和成功三条出口。 |

重点看收件流程的 `receive → destination → grade`。第 8 行会返回 `QUARANTINE`，第 16 行的本地字典只列了 `REUSE` 和 `REPAIR`。若返回隔离状态，第 17 行取值会触发 `KeyError`。本例故意留下缺口供静态复核。

[查看两行变更](../../atlas.html?project=service#pr)。随附的 [Git 历史](../../vendor/rough-service.bundle) 保留了新增隔离分类前后的两个版本。合集使用后一个提交，构建时逐个比对本目录的源文件。中文标签只改变展示，接口来自代码。

估价服务还有一个由调用方提供路径的别名，无法写出固定地址。普通字典和缓存也有 `get`，审计日志也有 `HandleFunc`，这些同名调用都不注册 HTTP 接口。路由注册证据只能说明源码中出现了声明，不能证明服务已经部署。

## 本地复核

从仓库根目录运行。完整的原生对照使用 Python 3.12、Node 24、TypeScript 5.9.3 和 Go 1.22 或更高版本。安装位置参考[原生解析器说明](../../skills/invaria-flow/references/native-facts.md)。

```sh
python3.12 -B skills/invaria-flow/scripts/analyze.py examples/rough-service --engine native --out output/device-service
python3.12 -B skills/invaria-flow/scripts/analyze.py examples/rough-service --engine native --verify output/device-service
```

打开 `output/device-service/index.html`，也可以在 `analysis.json` 中按注册行、处理函数和返回出处核对。[独立标注](../../model/atlas-service.json)固定了源码哈希和预期行号。
