"""Extract actual field definitions and inheritance from the pinned Django registry.

Run with the exported Saleor runtime dependencies. DB access is intentionally
unavailable here. Physical PostgreSQL facts are independently obtained by
prove-saleor.py against an isolated, migrated database.
"""
import ast
import datetime
import decimal
import gzip
import inspect
import json
import re
from functools import lru_cache
from pathlib import Path

from saleor_env import check_tree, prepare, repo, pin, root

check_tree()
prepare()
import django
django.setup()
from django.apps import apps
from django.db import connection, models
from django.core.exceptions import ValidationError
from django.db.models.fields import NOT_PROVIDED

catalog = [m for m in apps.get_models(include_auto_created=True)
           if m.__module__.startswith("saleor.") and not m._meta.proxy]
if len(set(m.__name__ for m in catalog)) != len(catalog):
    raise RuntimeError("Duplicate short class names. Qualify the colliding names in the catalog.")
classes = {}

@lru_cache
def parsed(file):
    return ast.parse((repo / file).read_text(encoding="utf8"), file)

def local_ref(cls):
    if not cls.__module__.startswith("saleor."):
        return None
    file = Path(inspect.getfile(cls)).resolve().relative_to(repo.resolve()).as_posix()
    node = next((c for c in parsed(file).body if isinstance(c,ast.ClassDef) and c.name==cls.__name__),None)
    if not node:
        return None
    return file,node

def ref(file,node):
    return {"file":file,"line":node.lineno}

def assignments(node):
    for f in node.body:
        if isinstance(f,(ast.AnnAssign,ast.Assign)):
            for target in f.targets if isinstance(f,ast.Assign) else [f.target]:
                if isinstance(target,ast.Name):
                    yield target.id, f

def register(cls):
    name=cls.__name__
    if name in classes:
        return name
    base=[] if cls is models.Model else [register(c) for c in cls.__bases__ if c is not object]
    meta=getattr(cls,"_meta",None)
    auto=getattr(meta,"auto_created",False)
    row={"parents":base,"module":cls.__module__,"abstract":bool(getattr(meta,"abstract",False)),
         "auto":auto.__name__ if auto else None,"declared":{}}
    if not auto and (target:=local_ref(cls)):
        file,node=target
        row.update(ref(file,node))
        row["declared"]={key:n.lineno for key,n in assignments(node) if not key.startswith("_")}
        row["ends"]={key:n.end_lineno for key,n in assignments(node) if n.lineno!=n.end_lineno and not key.startswith("_")}
        for sub in node.body:
            if isinstance(sub,ast.ClassDef) and sub.name=="Meta":
                row["meta"]={key:n.lineno for key,n in assignments(sub)}
                row["metaEnds"]={key:n.end_lineno for key,n in assignments(sub) if n.end_lineno!=n.lineno}
    classes[name]=row
    return name

def origin(cls,field):
    for parent in cls.__mro__:
        item=classes.get(parent.__name__,{})
        if field in item.get("declared",{}):
            return parent.__name__,item["declared"][field]
    if cls._meta.auto_created:
        parent=cls._meta.auto_created
        for group in parent._meta.local_many_to_many:
            if group.remote_field.through==cls:
                return origin(parent,group.name)
    return None,None

def plain(value):
    if isinstance(value,str):return str(value)[:180]
    if isinstance(value,(bool,int,float,decimal.Decimal)):return str(value)
    if value is None:return "NULL"
    if isinstance(value,(list,dict,tuple)) and not value:return "[]" if not isinstance(value,dict) else "{}"
    if callable(value) and getattr(value,"__name__",""):return value.__name__+"()"
    return None

def field_row(cls,field):
    owner,line=origin(cls,field.name)
    data={"name":field.name,"owner":owner,"line":line,"kind":field.__class__.__name__,
          "column":field.column,"db":field.db_type(connection),
          "null":bool(field.null),"blank":bool(field.blank),"primary":bool(field.primary_key),
          "unique":bool(field.unique),"index":bool(field.db_index),"editable":bool(field.editable)}
    if field.max_length is not None:data["max"]=field.max_length
    if field.default is not NOT_PROVIDED:data["default"]=plain(field.default)
    if field.db_default is not NOT_PROVIDED:data["dbDefault"]=plain(field.db_default)
    if getattr(field,"decimal_places",None) is not None:
        data["scale"]=field.decimal_places
        data["digits"]=field.max_digits
    if field.is_relation and getattr(field,"related_model",None):
        rel=field.remote_field
        data["target"]=field.related_model.__name__
        data["targetTable"]=field.related_model._meta.db_table
        data["relation"]="many" if field.many_to_many else "one" if field.one_to_one else "foreign"
        if field.many_to_many:
            data["through"]=rel.through.__name__
            data["column"]=None
            data["db"]=None
        else:
            data["targetColumn"]=field.target_field.column
            data["onDelete"]=getattr(rel.on_delete,"__name__",None)
            data["dbConstraint"]=field.db_constraint
    validators=[]
    for v in field.validators:
        label=getattr(v,"__name__",type(v).__name__)
        value=plain(v.limit_value) if hasattr(v,"limit_value") else None
        name=label+("("+value+")" if value else "")
        if name not in validators:validators.append(name)
    if validators:data["validators"]=validators
    if field.choices and type(field.choices) in [list, tuple]:
        data["choices"]=[plain(v[0]) for v in field.choices[:100] if plain(v[0])]
        data["moreChoices"]=len(field.choices)>100
    return {k:v for k,v in data.items() if v is not None}

def constraints(cls):
    result=[]
    meta=cls._meta
    for fields in meta.unique_together:
        result.append({"type":"unique_together","fields":list(fields)})
    for item in meta.constraints:
        out={"name":item.name,"type":type(item).__name__,"fields":list(getattr(item,"fields",()))}
        if getattr(item,"condition",None) is not None:
            out["condition"]=str(item.condition)
        if getattr(item,"nulls_distinct",None) is not None:
            out["nullsDistinct"]=item.nulls_distinct
        result.append(out)
    return result

for cls in catalog:register(cls)
entities={}
for cls in catalog:
    meta=cls._meta
    item={"table":meta.db_table,"app":meta.app_label,"primary":meta.pk.name,
          "fields":[field_row(cls,f) for f in [*meta.local_fields,*meta.local_many_to_many]],
          "constraints":constraints(cls),
          "indexes":[{"name":idx.name,"type":type(idx).__name__,"fields":idx.fields} for idx in meta.indexes]}
    entities[cls.__name__]=item
for key,item in classes.items():
    known={f["name"] for m in entities.values() for f in m["fields"] if f.get("owner")==key}
    item["declared"]={k:v for k,v in item["declared"].items() if k in known}
    if "ends" in item:item["ends"]={k:v for k,v in item["ends"].items() if k in known}

# A narrow probe of the exact ORM field, with no other fields or DB service.
name_field=apps.get_model("product","Product")._meta.get_field("name")
checks=[]
for label,value in [("null",None),("空字符串",""),("一个空格"," "),("1 个字","书"),
                    ("250 个字","书"*250),("251 个字","书"*251)]:
    try:
        name_field.clean(value,None)
        checks.append({"label":label,"passed":True})
    except ValidationError as exc:
        checks.append({"label":label,"passed":False,"code":exc.error_list[0].code})
if connection.connection is not None:raise RuntimeError("Unexpected database access")
payload={"pin":pin,"classes":classes,"entities":entities,"django":django.get_version(),"nameChecks":checks}
(root/"vendor/saleor-entities.json.gz").write_bytes(gzip.compress(json.dumps(payload,ensure_ascii=False,
    sort_keys=True,separators=(",",":")).encode(),mtime=0))
print(len(entities),"entities,",len(classes),"types,",sum(len(x["fields"]) for x in entities.values()),"fields")
print(checks)
