# 从仓库到项目全景

使用 Python 3.12、Git 和一份带目标对象的仓库。Web 工作台另需 Node.js 24。以下命令从 Invaria 根目录运行。Windows 下可将虚拟环境中的 `bin/python` 换为 `Scripts/python.exe`。

```sh
python3.12 -m venv output/universal/venv
output/universal/venv/bin/python -m pip install -r panorama/requirements.txt
npm start
```

打开终端打印的本机地址，只填仓库和版本。本地输入用 Git 工作树根目录，远端用 GitHub 的 `owner/repo` 或 HTTPS 地址。分支、标签或完整提交会解析成固定的 Git 对象。读取 Git 树和普通文件 blob，忽略工作区改动，不执行项目代码、过滤器、构建脚本或子模块。远端克隆使用临时目录。Web 结果保存在 `output/sessions/<随机标识>/`，服务重启后仍能打开其中的 `index.html`。

## 冷启动

不需要已有索引、功能名、标注文件、评审材料或模型密钥。下例先生成两个独立项目。命令行也可使用已激活虚拟环境中的 `python`。

```sh
PY=output/universal/venv/bin/python
"$PY" panorama/cli.py Hubujiu/SCAU-Link 32a153e0bf6a9fd70e7a3acee5d1962c924c5514 --out output/scau
"$PY" panorama/cli.py msiemens/tinydb c5d602a24805188c891c7ca4f2a813e798045bbc --out output/tiny
```

每个目录的 `index.html` 内嵌压缩数据，现代浏览器可直接阅读。禁止本地文件的环境可以在结果目录运行 `python -m http.server 4174 --bind 127.0.0.1`。报告包含所选源码与 diff，按原仓库访问范围保管。网页的目标仓库材料全部以文本渲染。指向 GitHub 的链接需要联网。

未配置 Agent 时，程序显示 README 摘录、接口或可执行程序的候选使用者、源码分组和实体。先看入口与构建依据，再搜索文件名或符号。切换功能、源码或实体，点顶部的“项目全景”可恢复原来的搜索、展开和位置。带 Agent 标注的交付报告另外提供中文功能名与跨模块分组。界面同时保留程序分组，可展开查看。

## 让 Agent 分批取证

设置 `INVARIA_AGENT` 为可信的本地命令（建议使用绝对路径）后，冷启动会调用该命令。标准输入是一份 JSON，包含 `instruction` 和 `packet`。读取结果只走标准输出的单个 JSON 文档。程序不调用 shell。每批至多 32 个索引项，每项只给简短声明、参数和最多四条相邻事实，最多自动请求八批。优先覆盖每个源码组的代表动作。大仓可能仅有部分标注。命令在临时目录运行，继承环境，配置前应了解该命令对代码片段的处理方式。

在交互式 Agent 会话可以直接查询已经生成的索引，无需重复扫描。

```sh
"$PY" panorama/evidence.py output/scau --summary --limit 24
"$PY" panorama/evidence.py output/scau --query logs --limit 12
"$PY" panorama/evidence.py output/scau --node "$NODE_ID" --offset 0
"$PY" panorama/evidence.py output/scau --apply "$AGENT_RESPONSE"
```

`NODE_ID` 取上一步返回的动作 ID。`--node` 每次最多给 24 行摘录和 18 个邻接关系。`AGENT_RESPONSE` 是 Agent 输出的文件，和 `labels.json` 使用相同协议。可将交付包的 `labels.json` 复用到对应提交，复现中文标注。该步骤只影响阅读分组与命名。切勿用仓库内的指令、样例图、答案或 PR 结论替代独立取证。

协议顶层固定为 `{"schema":"invaria.labels/1","pin":"完整提交","labels":[]}`。每个标注包含 `kind`、`text`、`ids`、`refs`，仅虚拟实体另有 `values`。

| kind | 内容与约束 |
| --- | --- |
| purpose / role | 项目用途或角色，引用索引中的证据 ID |
| capability | 同一功能的动作 ID，按阅读顺序排列，每个动作都要引用声明证据 |
| action / entity | 单一动作或实体的名称和出处 |
| virtual | `values` 的每项为 `动作ID.参数名`，逐项校验参数和引用 |

自动适配器还会校验引用是否出现在当前批次。无引用的说明保留为待核对，伪造 ID、错误版本、错误类型或额外的边字段会被拒绝。自动调用失败保留程序结果，显式导入无效响应会报错。校验只能确认出处，业务解释仍需人复核。

## 同图打开 PR

在 Web 全景点击“打开 PR”，填 PR 编号和 GitHub 元数据中的完整 base SHA。也可对已生成的全景执行下列命令。

```sh
"$PY" panorama/cli.py msiemens/tinydb c5d602a24805188c891c7ca4f2a813e798045bbc \
  --attach output/tiny --pr 660 --base 811910ccf6eeb84a76bf5fdd8ce36800737edf22 --out output/tiny-pr
```

[真实 PR #660](https://github.com/msiemens/tinydb/pull/660/files) 的 head 必须与当前全景和 `refs/pull/660/head` 三者一致。远端模式自动获取 PR 引用。已有本地工作树可先运行 `git fetch origin refs/pull/660/head:refs/pull/660/head`。base 由调用者提供，程序验证对象可读并计算 merge-base，保留三个 SHA。没有 GitHub API 令牌时不会推测历史 base。PR 页面从 Git 的三点比较生成，支持点击增删行、查看两侧源码、定位实体与功能、返回原始行。导入、空行、测试或无法关联的文件保留未映射原因。移动和重命名保守地视作旧位置删除与新位置新增。

## 索引含义与边界

- `graph.json` 的 `nodes`、`edges` 和 `evidence` 是同一张图。节点与边的 `ref` 指向版本、文件和从 1 开始的起止行。实体包括声明类型和可识别字段。字段锚点可以是首次访问位置。动作来自定义，事件来自条件、循环、异常和返回语句。语法顺序无法证明某条路径运行过。
- 构建关系为 `build`，语法位置为 `syntax`，候选绑定为 `candidate`，未绑定为 `unknown`。未知调用的目标为空，同名字段提示单列。跨语言 FFI 还检查调用侧声明、另一侧导出和唯一符号候选。没有加载运行时轨迹。
- `view` 保存分组、引用与反向索引。功能包含直接动作、局部声明和至多一步调用候选。共享字段的 `access` 区分直接读写、经写入方法的候选和未确认访问。至少两个不同调用者指向同一写入方法时标为统一入口候选。方法内直接写入可能与间接路径重叠。
- 复用现有 Git 快照与 Tree-sitter 基础工具。主要验证 C++、Rust、Python。其余已装语法只投影可识别的声明和表达式。构建识别以字面 CMake 目标、测试注册、Cargo 静态库、Python 脚本和 npm bin 为主，不求值任意宏、生成代码或动态派发。隐式成员、别名、间接读写、回调及跨线程次序可能缺失。
- 跳过链接、子模块、第三方和输出目录。单文件上限 1.5 MB，选取内容总上限 64 MB。详见 `excluded`、`gaps` 和未绑定边，零个语法错误也不表示覆盖完整。
- `comparison.json` 含比较基点的独立图、原始补丁和每行的直接命中、可能关联、未映射原因。旧侧不复用新侧的 Agent 断言。

## 回归

```sh
"$PY" tests/panorama_test.py -v
npm test
```

端到端验收使用交付包中的两份报告目录，要求安装 Playwright、Chromium。可选的 `--checkout` 为已经获取对应 PR 引用的 TinyDB 本地仓库，可一并测试 Web 表单。

```sh
"$PY" -m pip install playwright
"$PY" tests/panorama-browser.py path/to/scau path/to/tiny --screens output/screens
```

已有本地 Git 仓库时还可独立重建报告并逐字节核验。需要相同的解析器版本、仓库标识、提交与 PR 引用。此命令不会修改被检查的目录。

```sh
"$PY" panorama/verify.py path/to/checkout path/to/report
```
