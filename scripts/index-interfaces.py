"""Extract GraphQL input contracts from the pinned public SDL. No requests are sent."""
import json
from graphql import parse, print_ast, build_ast_schema, validate, get_variable_values
from saleor_env import check_tree, repo, root, pin

check_tree()
file="saleor/graphql/schema.graphql"
doc=parse((repo/file).read_text(encoding="utf8"))
types={t.name.value:t for t in doc.definitions if getattr(t,"name",None) and hasattr(t,"fields")}
get=lambda owner,key:next(f for f in types[owner].fields if f.name.value==key)
schema=build_ast_schema(doc,assume_valid=True)
specs={
    "productCreate":("input",{"input":{"name":"旅行背包","productType":"<商品类型 ID>","category":"<分类 ID>","weight":1}},
        "product { id name slug }"),
    "productChannelListingUpdate":("id input",{"id":"<刚创建的商品 ID>","input":{"updateChannels":[{"channelId":"<渠道 ID>","isPublished":True}]}},
        "product { id name }"),
    "checkoutLinesAdd":("id lines",{"id":"<结算单 ID>","lines":[{"variantId":"<商品规格 ID>","quantity":2}]},
        "checkout { id }"),
    "checkoutAddPromoCode":("id promoCode",{"id":"<结算单 ID>","promoCode":"EXAMPLE"},"checkout { id }"),
    "checkoutComplete":("id",{"id":"<结算单 ID>"},"order { id number } confirmationNeeded"),
    "orderFulfill":("order input",{"order":"<订单 ID>","input":{"lines":[{"orderLineId":"<订单行 ID>","stocks":[{"warehouse":"<仓库 ID>","quantity":1}]}]}},"order { id status }"),
    "order":("id",{"id":"<草稿订单 ID>"},"id status canFinalize"),
    "draftOrderComplete":("id",{"id":"<草稿订单 ID>"},"order { id status }"),
    "orderCancel":("id",{"id":"<订单 ID>"},"order { id status }"),
    "orderRefund":("id amount",{"id":"<订单 ID>","amount":20},"order { id status }")
}
inputs={}
def entry(f,depth=0):
    name=f.name.value
    type_name=print_ast(f.type)
    simple=type_name.strip('![]')
    default=getattr(f,'default_value',None)
    row={"name":name,"type":type_name,"line":f.name.loc.start_token.line,
        "required":type_name.endswith("!") and default is None,
        "deprecated":any(d.name.value=='deprecated' for d in f.directives)}
    if default:row["default"]=print_ast(default)
    if simple in types and types[simple].kind=="input_object_type_definition":
        if simple not in inputs:
            inputs[simple]={"line":types[simple].name.loc.start_token.line}
            inputs[simple]["fields"]=[entry(t,depth+1) for t in types[simple].fields]
        row["child"]=simple
    return row
ops={}
for name,(keys,variables,fields) in specs.items():
    method="Query" if name=="order" else "Mutation"
    field=get(method,name)
    args=[entry(v) for v in field.arguments]
    names=keys.split()
    keys_to_types={arg["name"]:arg["type"] for arg in args}
    signature=", ".join("$"+k+": "+keys_to_types[k] for k in names)
    arguments=", ".join(k+": $"+k for k in names)
    request=method.lower()+" "+name[0].upper()+name[1:]+"("+signature+") {\n  "+name+"("+arguments+") {\n    "+fields
    if method=="Mutation":request+="\n    errors { field code message }"
    request+="\n  }\n}"
    op=parse(request)
    errors=validate(schema,op)
    if errors:raise ValueError((name,[e.message for e in errors]))
    validated=get_variable_values(schema,op.definitions[0].variable_definitions,variables)
    if type(validated)!=dict:raise ValueError((name,[e.message for e in validated]))
    ops[name]={"name":name,"method":method,"line":field.name.loc.start_token.line,"args":args,
               "returns":print_ast(field.type),"request":request,"variables":variables}
result={"file":file,"pin":pin,"inputs":inputs,"ops":ops,"canFinalize":entry(get("Order","canFinalize"))}
(root/"vendor/saleor-interfaces.json").write_text(json.dumps(result,ensure_ascii=False,indent=2)+"\n",encoding="utf8",newline="\n")
print(len(ops),"validated operation documents,",len(inputs),"nested input types")
