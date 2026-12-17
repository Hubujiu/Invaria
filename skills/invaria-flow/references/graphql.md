# 同一个 GraphQL 地址背后的业务

一个地址可以承载很多种功能。先看具体查询、变更和订阅，再分别找字段声明、实现和证据。接口组由装配位置区分。同名字段出现在两个组中时，保留各自的定义。

## 从代码查功能

使用 [分析器](../scripts/analyze.py) 的默认或原生模式。Python 仓库里的 Graphene 构造与字段声明使用静态语法分析，无需导入或运行项目。

```sh
python -B -X utf8 "$skill/scripts/analyze.py" "$repo" --out "$out"
```

1. 打开 `index.html#operations`，输入对外的字段名，或从声明文件选取功能。先分清接口组和操作种类，再点目标名称。函数与 HTTP 的连线图仍在 `#map`。
2. 回到装配行核对 query、mutation 或 subscription 使用的根类。检查字段是否改名、是否显式指定了处理函数、由哪个父类提供，以及子类有没有覆盖。声明可以来自一个模块，实现在另一个模块。
3. 区分直接解析方法、变更方法和框架中调用的业务钩子。能定位到声明不代表处理已发生。装饰器可能改变调度，工厂和默认读取也可能没有可定位的用户函数。保留包装标志与未确定项。
4. 原始记录位于 `analysis.json` 的 `graphqlFields`。按来源、装配位置、操作类别和公开名消歧，再核对 `file`、`line`、`role`、`target` 与 `evidence`。同一函数可以供多个字段使用。记录独立于普通调用边，不能用来判定越层、递归或运行时可达。

## 只读接口契约

仓库有 GraphQL Schema Definition Language 文件时，可明确指定其中一份。路径相对于仓库，服从版本、包含和排除范围。

```sh
python -B -X utf8 "$skill/scripts/analyze.py" "$repo" --graphql-schema api/schema.graphql --out "$out"
python -B -X utf8 "$skill/scripts/analyze.py" "$repo" --graphql-schema api/schema.graphql --verify "$out"
```

可以仅有一份 `.graphql`、`.graphqls` 或 `.gql` 契约。支持默认根、自定义根、同一文件内的类型扩展与显式分组信息。客户端请求、只有扩展的残片、重复或缺失的根声明不能作为完整契约。解析仅检查支持范围内的语法和根字段，未对所有外部类型引用作完整的 GraphQL 校验。

显式选择的契约与同一仓库内的代码装配分别展示。契约只说明所声明的接口，可能早于或晚于当前实现。名称相同也不能推断真实绑定，更不能把两个来源的行数相加当作独立功能数量。若字段有差异，先核对版本、目标服务与生成步骤。

## 复核变更

比较提交时 `--graphql-schema` 所指的文件要在新版范围内。聚焦 PR 时只展示与补丁相关的声明或目标。原来就存在的函数可能落在聚焦范围外，必要时取消 `--focus-pr` 回看全图。字段改名、方法改动和消费者是否已适配是三个独立问题。用 [变更审查](pr-context.md) 回看原始行，用 [图纸校验](atlas.md) 检查版本与内容。
