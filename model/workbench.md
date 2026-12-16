# 从数据表核对业务实体

以“发布商品 → 填写商品资料”为例，先看接口传入的字段，再看实体上的定义和验证位置，最后核对部署中的表结构。字段同名只能提供匹配线索。外键给出相邻表的位置，无法证明一次调用一定读写了它。

## 在原型中打开

1. 在 Windows 上将本项目与 `local-api-workbench` 放到同一目录下。双击 [start-workbench.cmd](../start-workbench.cmd) 后，进入“发布商品 → 填写商品资料 → 实体与表 → 核对实库”。在[商品表](../index.html#saleor/entities/Product~db~name)中点“读取本机 SQLite”。默认查询随附的空表。页内来源会显示实际读取方式。
2. 要核对自己的 SQLite 文件，可在 PowerShell 中先设置以下两个环境变量，再启动服务。仅本地服务可读本机文件，浏览器不接收文件路径。页面只能查询索引中列出的表。直接打开 HTML 也可以查看预置的 PostgreSQL 结构，或导入工作台的单表结果。

```powershell
$env:INVARIA_WORKBENCH_ROOT = 'D:\Workspace\local-api-workbench'
$env:INVARIA_DB = 'D:\demo\sample.sqlite3'
node server.mjs --open
```

3. 核对页可切换差异和待核实项，点击某列查看实体属性。手动读取和导入仅替换当前标签页中这一张表的对照。还原后重新使用固定版本的 PostgreSQL 记录。

## 和 Local API Workbench 交换结构

1. 在 Invaria 选择要核对的表，取得对应数据库的单表查询。查询只读取目录中的列、主键、外键、空值、单列唯一信息及可用的长度上限。当前版本支持普通单段标识符，使用 SQLite 的 `main`、PostgreSQL 的 `current_schema()` 或 MySQL 的 `DATABASE()`。
2. 在工作台的“数据库查询”页选择正确的库和只读权限，运行该条 `SELECT`，从“查询结果”编辑器复制完整 JSON。无须导出项目、会话、连接配置或业务记录。
3. 在 Invaria 核对同一张表时载入这份 JSON。完整结构、表名、列名唯一性及截断状态都会检查。导入结果属于一次快照，不附带运行时间或数据库身份认证，不能证明之后的库结构未变化。
4. 若要把选中的字段带回工作台，可使用参数字典 JSON。进入“导入字典”，选择“Raw-Json格式”，粘贴并预览。导入前核对字段类型、命名和重名处理方式。此文件不含请求值、数据库默认值、凭据或脚本。

`workbenchDictionary` 只生成字段定义建议。数据库列非空时可能由服务端生成值，不能据此要求客户端必须传参。SQLite 声明的 `VARCHAR(16)` 长度通常不限制写入，所以保留 `declaredLength` 并将 `maxLength` 置空。是否在模型层或业务层执行长度校验，需要回看具体源码。导出的字典不把 SQLite 的声明长度当作生效上限。

## 从本地 SQLite 直接读取

在项目根目录运行下例，可以直接调用已有工作台的受限只读查询器。请只传入本机可信的代码目录和 SQLite 数据库文件。示例使用命令行参数，不会寻找个人工作区或已有会话。

```powershell
node --input-type=module -e "import {listSQLiteTables} from './lib/workbench.mjs'; console.log(await listSQLiteTables(process.argv[1],process.argv[2]))" "D:\demo\sample.sqlite3" "D:\Workspace\local-api-workbench"
node --input-type=module -e "import {readSQLiteSchema} from './lib/workbench.mjs'; console.log(await readSQLiteSchema(process.argv[1],process.argv[2],process.argv[3]))" "D:\demo\sample.sqlite3" "product_product" "D:\Workspace\local-api-workbench"
```

省略最后一个工作台目录参数时，适配器使用 Node.js 24 的 `node:sqlite` 只读连接。显式指定目录时，读取其 `src/database.mjs` 中的 `querySQLiteBounded`。工作台不可用则报错，避免默默切换数据来源。工作台已有的数据库授权和 SSH 会话不会转移。这个直接连接方式只适用于 SQLite，PostgreSQL 和 MySQL 使用工作台的元数据结果。

## 解释边界

- 目录查询不读取业务行、默认值和注释。数据库字段名与表名本身也可能敏感，跨团队交接前请核对共享范围。
- `primaryKey` 表示参与主键。`unique` 只标记独立生效的单列唯一条件。复合唯一索引、部分唯一索引和带表达式的约束不能简化成任意单列唯一。
- `references` 给出可以唯一确定的同模式引用。暂不展开多个外键指向、跨模式引用、触发器、行级权限、函数约束或完整的 `CHECK` 表达式。未列出约束时，仍需结合迁移与数据库定义确认。
- SQLite 目录只包含普通表，不列视图、系统表和虚拟表。PostgreSQL 模板使用 `pg_index.indnkeyatts` 等现代目录属性。单次预览最多 1,000 行，截断结果不可用于核对。

## 可重复核对

[适配器](../lib/workbench.mjs) 对接工作台版本 `bf40d435` 的 `src/database.mjs`、`src/database-values.mjs`、`src/parameter-dictionary.mjs` 以及 `desktop/native-ui/Database.tsx` 展示的查询结果格式。

[自动检查](../tests/workbench.test.mjs) 仅创建临时示例库。以下命令会额外调用本机工作台的查询器和字典解析器。设置 `INVARIA_TEST_PGLITE_PATH` 为可信 PGlite 模块入口文件的绝对路径，还可以在内存中核对 PostgreSQL 目录查询。MySQL 模板已做语法和结果格式核对，尚未连接实际 MySQL 服务。

```powershell
$env:INVARIA_TEST_WORKBENCH_ROOT = 'D:\Workspace\local-api-workbench'
node --test tests/workbench.test.mjs
```
