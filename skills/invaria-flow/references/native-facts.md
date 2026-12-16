# JavaScript、TypeScript 与 Go 原生解析

分析器只把选中的源码快照交给解析器。它不会安装依赖、加载目标项目的配置或插件、运行项目代码或调用 `go generate`。从已安装的 Skill 中调用时，把以下命令里的 `skills/invaria-flow` 改为安装路径，示例仓库路径换成实际目录。

## 在可信目录准备工具

JavaScript 和 TypeScript 共用 Node 24 与 TypeScript 5.9.3。可在 Invaria 根目录将编译器安装到 Skill 的专用目录。

```sh
npm install --prefix skills/invaria-flow --no-save --no-package-lock --ignore-scripts --no-audit --no-fund typescript@5.9.3
node --version
```

解析器校验官方包内 `lib/typescript.js` 的 SHA-256，拒绝版本或内容不符的文件。也可把环境变量 `INVARIA_TYPESCRIPT` 设为该文件的绝对路径。Node 可执行文件可用 `INVARIA_NODE` 指定。安装目录及这些路径都应由分析人员控制。Node 的权限模式只允许读取解析器临时目录内的脚本与已校验的编译器副本，源码由标准输入传入。

Go 需要官方 Go 1.20 或更高版本。用 `go version` 确认工具链，若 PATH 中有同名程序，用 `INVARIA_GO` 指定 Go 可执行文件的绝对路径。解析器只在临时目录编译并运行随 Skill 分发的 `facts_go.go`，禁用工作区、用户 Go 配置、工具链下载、模块代理与 cgo。导入解析只看快照内的 `go.mod` 和源码。同包调用可跨文件，跨包调用需保留相应的 `go.mod`。

工具准备完成后，分析无需联网。只读范围指待分析项目。解析器使用临时目录，Go 可以写入本机编译缓存。请从可信工具目录启动，确保 PATH、工具链和缓存均由自己管理，输出目录放在待分析项目之外。

## 自测

在完整轻量项目中，用尚不存在的输出目录运行以下命令。

```sh
python -B -X utf8 skills/invaria-flow/scripts/analyze.py examples/rough-web --engine native --out output/web
python -B -X utf8 skills/invaria-flow/scripts/analyze.py examples/rough-go --engine native --out output/go
```

打开各输出目录的 `index.html`。设备借用示例的 `lend` 漏掉 `WAITLIST`，行李寄存示例的 `Issue` 漏掉 `PAYMENT_DUE`。旧日志接口丢弃了 `error`，该结果只列为候选，需确认是否允许忽略。对照函数补齐结果或提供兜底时不会重复提示。

## 如何理解证据

- `proven` 表示在已绑定的直接调用与有限字面值集合之间，末尾分流存在可定位的遗漏。是否构成业务缺陷、生产中是否到达该路径，仍需核对入口约束与运行证据。
- 对于固定字面实参，会沿形参比较、提前返回和简单 switch 收窄结果。遇到无法静态解释的运算、参数改写或不完整的返回集合，可能只有诊断和事实列表。
- 动态接收者及多个同名平台实现只保留候选。解析器不加载外部类型库、路径映射、构建标签或依赖包。Go 本地包发生循环导入时，会在导入行给出诊断。Go 的接口派发、并发和 defer，以及 JavaScript 的生成器、装饰器和复杂异常处理，需要进一步核查。
- 控制流图展示正常语句跳转，含显式返回、抛出、分流、汇合与循环。隐式异常、回调调度顺序和外部服务状态不在这张图的证明范围内。语法错误按文件报告，同一快照的有效文件仍可分析。

## 从 HTTP 注册声明进入流程

原生解析器把可核对的注册记录放在处理函数的 `declarations` 中。点击时应同时检查注册文件与处理函数所在文件。证据等级 `declaration` 只描述代码中的声明，不能证明服务已启动、应用加载了这段声明或该地址在生产中可访问。

| 框架 | 能核对的写法 | 留给读者核对 |
| --- | --- | --- |
| Express | 从 `express` 的导入或直接 `require` 追到 `const app = express()`、`const router = express.Router()` 等绑定，再检查 `router.post('/orders', submit)` 或 `router.route('/orders').get(list)` 的字面路径和唯一处理函数。 | 工厂、动态路径或未知接收者。中间件链需检查每个步骤。 |
| Go net/http | 按包绑定识别 `http.HandleFunc`、`http.DefaultServeMux.HandleFunc`、直接用 `http.NewServeMux()` 创建的接收者，以及 `http.Handle(path, http.HandlerFunc(handler))`。检查标准处理函数签名。 | 接口返回值、类型别名、运行时绑定、主机名模式或未识别的路由器。 |

Express 注册传入多个参数或可定位的字面数组时，查看诊断的 `registration.handlers`。它按源码顺序记录中间件及其位置，`source` 指向具名数组的声明。只有能静态定位的函数才带 `target`。前置步骤可能已经响应请求，也可能调用 `next()`，因此链尾函数不会被标为唯一入口。

Go 注册调用工厂时，`via` 保留工厂定义。仅当函数直接返回唯一闭包（`factory-return`），或返回的具体结构体类型有唯一且签名匹配的自有 `ServeHTTP` 方法（`serve-http`），才标为间接入口。工厂本身和传入的回调均不会代替真正注册的函数。返回不同闭包或接口需要人工核对。

Go 的 `"GET /items/{id}"` 按 Go 1.22 起的模式语法保留方法和路径，单独的 `"/items"` 记为 `*`。Express 的 `all` 也记为 `*`。路由器可在多个位置挂载，图中仅展示注册点本身的路径，不拼接猜测的前缀。被局部同名变量遮蔽的框架绑定不能作为入口依据。

## 接口向调用方发出了什么

先看处理函数的 `responses`，再对照 `returns`。例如 Express 处理函数执行 `res.render('receipt')` 后到达函数末尾，可以同时有一条渲染动作和一条隐式返回 `undefined`。只看函数返回值会遗漏这次渲染。响应动作记录代码尝试做的事，无法确认请求一定走到该处，也无法确认内容已成功送达。

每个动作保留处理函数所在文件、方法调用行、结束行和原表达式摘录。控制流图可用时还会关联节点及已识别的路径条件。遇到复杂异常处理时，可能只有调用位置。只有能核对的显式状态值才带 `status`。如果状态值在调用的后续行，`statusLine` 可定位到该行。

- **Express** 只认已绑定处理函数的第二个运行时参数。给 `res.status(409).json(body)` 记两个动作，先设置状态，再发送 JSON。若写成 `res.status(409)` 和 `res.json(body)` 两句，后一条不会沿用前一句的状态推断。可识别 `send`、`json`、`sendStatus`、`end`、`redirect` 和无回调的简单 `render`。渲染结果被交给回调时，不据此认定已发送。
- **Go net/http** 只认已绑定的 `http.ResponseWriter` 形参。调用 `WriteHeader` 会写出响应头，`Write` 写出内容。还能核对 `http.Error`、`http.Redirect`、`http.NotFound` 和以该形参为目的地的部分标准库写入，包括 `fmt.Fprintf`、`io.WriteString`、`json.NewEncoder(w).Encode` 以及可追到标准库模板构造器的 `Execute`。状态值可来自显式整数常量或已绑定的 `net/http` 状态常量。`w.WriteHeader(decision(...))` 只保留调用，需继续查看 `decision` 的分支。

同名变量、被改写的接收者、别名、转交其他函数的写入及中间件链都可能需要人工复核。某个函数未列出动作，不能据此判定它漏发响应。运行期替换、异常传播和重复发送时最终生效的状态，应再用请求记录或测试确认。
