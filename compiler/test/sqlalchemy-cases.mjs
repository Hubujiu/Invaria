// Trusted source strings below are shared by the static and isolated runtime
// tests. Neither the runtime test nor this module is loaded by the compiler.
export const imports=`import sqlalchemy as sa
from sqlalchemy.orm import Session, aliased
from ledger.models import Stock, engine
`
export const session=(code,name='test_case')=>`${imports}
def ${name}(method="execute"):
    with Session(engine) as s:
        ${code.replaceAll('\n','\n        ')}
        s.commit()
`
const change='sa.update(Stock).where(Stock.sku == "tea").values(quantity=Stock.quantity-1)'
const raw='"UPDATE warehouse_stock SET quantity=9"'
export const cases=[
  ['statement_only',`statement = ${change}`,'',12],
  ['unused_select','sa.select(Stock)','',12],
  ['session_execute',`s.execute(${change})`,'UPDATE',11],
  ['named_arg',`stmt = ${change}\ns.execute(statement=stmt)`,'UPDATE',11],
  ['connection',`s.connection().execute(${change})`,'UPDATE',11],
  ['core_update','s.execute(Stock.__table__.update().values(quantity=6))','UPDATE',6],
  ['rollback',`s.execute(${change})\ns.rollback()`,'UPDATE',12],
  ['getattr_constant',`key="exe"+"cute"\ngetattr(s,key)(${change})`,'UPDATE',11],
  ['getattr_connection',`getattr(s.connection(),"execute")(${change})`,'UPDATE',11],
  ['getattr_query','getattr(s.query(Stock).filter_by(sku="tea"),"delete")()','DELETE',null],
  ['getattr_query_read','getattr(s.query(Stock),"count")()','SELECT',12],
  ['getattr_dynamic',`getattr(s,method)(${change})`,'UPDATE',11,'review'],
  ['bound_method',`send=s.execute\nsend(${change})`,'UPDATE',11],
  ['scalar_read','s.scalar(sa.select(Stock.quantity))','SELECT',12],
  ['select_execution','s.execute(sa.select(Stock))','SELECT',12],
  ['scalar_dml',`s.scalar(${change}.returning(Stock.quantity))`,'UPDATE',11],
  ['scalars_dml',`s.scalars(${change}.returning(Stock))`,'UPDATE',11],
  ['wrapped_dml',`s.execute(sa.select(Stock).from_statement(${change}.returning(Stock)))`,'UPDATE',11],
  ['bulk_execute','s.execute(sa.update(Stock),[dict(sku="tea",quantity=4)])','UPDATE',4],
  ['bulk_update','s.bulk_update_mappings(Stock,[dict(sku="tea",quantity=3)])','UPDATE',3],
  ['bulk_insert','s.bulk_insert_mappings(Stock,[dict(sku="cake",quantity=7)])','INSERT',12],
  ['query_update','s.query(Stock).filter(Stock.sku=="tea").update({Stock.quantity:3})','UPDATE',3],
  ['query_delete','s.query(Stock).filter_by(sku="tea").delete()','DELETE',null],
  ['query_count','s.query(Stock).count()','SELECT',12],
  ['text_write',`s.execute(sa.text(${raw}))`,'UPDATE',9],
  ['driver_sql',`s.connection().exec_driver_sql(${raw})`,'UPDATE',9],
  ['text_read','s.execute(sa.text("SELECT quantity FROM warehouse_stock"))','SELECT',12],
  ['merge','s.merge(Stock(sku="tea",quantity=7))','SELECT UPDATE',7],
  ['delete','s.delete(s.get(Stock,"tea"))','SELECT DELETE',null],
  ['add','s.add(Stock(sku="cake",quantity=7))','INSERT',12],
  ['add_all','s.add_all([Stock(sku="cake",quantity=7)])','INSERT',12],
  ['row_update','row=s.get(Stock,"tea")\nrow.quantity-=2\ns.scalar(sa.select(Stock.quantity))','SELECT UPDATE SELECT',10],
  ['row_setattr','a=aliased(Stock)\nrow=s.scalar(sa.select(a))\nsetattr(row,"quantity",6)','SELECT UPDATE',6],
  ['first','row=s.scalars(sa.select(Stock)).first()\nrow.quantity=1','SELECT UPDATE',1],
  ['row_alias','row=s.get(Stock,"tea")\nother=row\nother.quantity=5','SELECT UPDATE',5],
  ['detached','row=s.get(Stock,"tea")\ns.expunge(row)\nrow.quantity=0','SELECT',12],
  ['detached_alias','row=s.get(Stock,"tea")\na=row\ns.expunge(a)\nrow.quantity=1\na.quantity=2','SELECT',12],
  ['reattach','row=s.get(Stock,"tea")\ns.expunge(row)\nrow.quantity=2\ns.add(row)','SELECT UPDATE',2],
  ['conditional_detach','row=s.get(Stock,"tea")\nif not method:\n    s.expunge(row)\nrow.quantity=5','SELECT UPDATE',5,'review'],
  ['dynamic_statement',`cmd = ${change} if method else sa.select(Stock)\ns.execute(cmd)`,'UPDATE',11,'review'],
  ['dynamic_text',`s.execute(sa.text(${raw} if method else "SELECT 1"))`,'UPDATE',9,'review'],
  ['named_table','other=sa.table("warehouse_stock",sa.column("quantity"))\ns.execute(other.update().values(quantity=0))','UPDATE',0],
  ['table_delete','s.execute(sa.delete(sa.table("WAREHOUSE_STOCK")))','DELETE',null],
  ['table_read','items=sa.table("warehouse_stock",sa.column("sku"))\ns.execute(sa.select(items.c.sku))','SELECT',12],
  ['table_dynamic','other=sa.table("warehouse_stock" if method else "other")\ns.execute(other.delete())','DELETE',null,'review']
].map(([id,code,operations,left,expect])=>({id,code,operations,left,
  expect:expect??(/UPDATE|DELETE|INSERT/.test(operations)?'write':operations?'read':'none')}))
