# HTTP 入口独立核对

7 个上游项目、26 份文件，共 59 个 HTTP 注册位置。按请求方法拆开有 63 项。下表以**源码注册位置**为单位，区分能定位声明、能进入处理函数和只能确认存在中间件链。线上地址、访问权限和实际运行情况需另查。

## 首轮盲测

在首轮公开 CLI 运行前按源码[冻结标注](interface-cases.json)，清单 SHA-256 为 `02c686dd7f775d4e38be6ebe2ba35e44cd6f9ece10c7207a806c89f35b41eb0b`。原生路线在 47 处可指向单个视图或回调的声明中准确登记 44 处。首要入口显示 40/44 个单处理器和 3/3 个带额外装饰器的视图。Flask 的 3 处默认 GET 被记为通配方法。FastAPI 的 `test_email` 已登记，因函数名被当成测试过滤。

8 个 Express 数组与 4 个 Go 工厂均在注册行给出诊断，首轮结构化匹配为 0/8 和 0/4。35 处非路由对照误报 0 处。下方复测仍用这份标注，已经向实现者反馈过首轮问题。

## 当前复测

<!-- interface-results -->

| 上游版本 | 文件 | 准确登记 | 单处理器入口 | 装饰视图入口 | 数组链证据 | 工厂入口 | 非路由误报 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| [flaskr](https://github.com/pallets/flask/tree/49943b5a94413a530761350f04e896f76e8d620e) | 4 | 8/8 | 5/5 | 3/3 | — | — | 0/8 |
| [fastapi](https://github.com/fastapi/full-stack-fastapi-template/tree/a79cf1cd4c4b3884b24a9361844726736ae423fb) | 3 | 7/7 | 7/7 | — | — | — | 0/5 |
| [go-cloud](https://github.com/GoogleCloudPlatform/golang-samples/tree/54fabaa8bc93d15ea4c4a5da8ceba2afeee52ad6) | 3 | 2/2 | 2/2 | — | — | — | 0/2 |
| [node-cloud](https://github.com/GoogleCloudPlatform/nodejs-docs-samples/tree/42ecb4a279a87430d95ffdaeaa25a92eff47a883) | 2 | 3/3 | 3/3 | — | — | — | 0/2 |
| [mdn-library](https://github.com/mdn/express-locallibrary-tutorial/tree/c58e408e8634765f0e32e60dd85de9f3dd65063d) | 12 | 27/27 | 27/27 | — | 8/8 | — | 0/16 |
| [go-wiki](https://github.com/golang/website/tree/caa06478eed70a2f3345b3c50a9e2e41ef585257) | 1 | — | — | — | — | 3/3 | — |
| [go-outyet](https://github.com/golang/example/tree/7f05d217867b2af52b0a28c6d1c91df97e1b5b39) | 1 | — | — | — | — | 1/1 | 0/2 |
| 合计 | 26 | 47/47 | 44/44 | 3/3 | 8/8 | 4/4 | 0/35 |

未给出结构化登记的有 0 处，已给出但位置、方法或绑定不符的有 0 处。另有 0 处清单外登记，其中非路由对照误报 0 处。

<!-- /interface-results -->

- **准确登记**核对单个处理器和装饰视图的注册文件、行号、方法全集、字面路径，以及目标文件、定义行和名称。接受与标注一致的明确前缀。匿名函数按文件和定义行核对。多方法声明需要全部匹配，不扩展隐式 HEAD 和 OPTIONS。
- **入口**还须出现在总览的首选项里。装饰视图核对被装饰的定义，不表示登录检查必然放行。工厂需要识别返回闭包或具体类型的 `ServeHTTP`，并标出工厂出处。Go Wiki 三处注册共用一个返回闭包，命中不代表已追到各自的业务回调。
- **数组链证据**要求结构化中间件记录能指向登记行、方法、路径、导出数组的名称和定义行，并能定位末尾处理函数。把末项当作直接入口或仅有普通诊断均不计命中。
- **选择偏差**不能忽略。片段由人工选取，官方示例和教程占比高。MDN 图书馆一组就有 35 处声明，其中目录 33 处，另两处独立。部分项目只取入口文件，缺少依赖、挂载配置或实现。Go Wiki 带 `go:build ignore`，这里只查源码注册。结果不能外推为其他仓库的准确率，也不计入[七语言分支对照](atlas-benchmark.md)。

## 接口会写出什么

从同一批文件另取 16 个注册点、14 个处理函数，按源码位置独立核对[响应动作](../tests/http-outcomes.test.mjs)。24 处动作中有 17 处写出、5 处显式设置状态、2 处显式抛出 HTTP 异常。逐项复测均能定位。另有 14 处普通调用或声明元数据未被误报为响应动作。这组检查不计入上面的 59 个注册位置。

例如 Express 处理函数写出网页后可能隐式返回 `undefined`。四处这样的隐式返回仍可查，对外写出另列。三处普通业务对象返回也照原样保留。设置状态、调用发送函数与客户端实际收到响应是三个不同问题。静态结果只回答源码做了哪些操作。

## 离线复现

使用 Python 3.12、Node 24、TypeScript 5.9.3 与 Go 1.22 或更新版本。参见[原生工具说明](../skills/invaria-flow/references/native-facts.md)。上游源码不随报告分发。按[冻结清单](interface-cases.json)把文件放在本地副本目录下的对应 ID 子目录中，保留提交中的相对路径与字节。脚本只复制清单文件，校验 Git blob 与 SHA-256，再用公开 CLI 构建并核验。默认不下载任何源码或依赖。

```sh
python3.12 -B scripts/evaluate-interfaces.py --copies output/holdouts
node --test tests/http-outcomes.test.mjs
```

可用 `--repo flaskr=/path/to/flask` 覆盖单个副本位置，或用 `--json` 查看逐位置结果。默认只校验当前复测表。核对变化后加 `--write` 刷新表格，首轮记录与标注保持不变。

第二条命令默认在 `output/holdouts` 读取同样的副本，可用 `INVARIA_HTTP_COPIES` 指定其他目录。未提供副本时会跳过相应的真实样本，仍可运行本地对照。
