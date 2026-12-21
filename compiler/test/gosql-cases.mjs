// Trusted database/sql bodies. The Go harness compiles these exact bytes.
// A statement contributes effects only at Exec or Query, never at Prepare.
export const file='src/catalog/probes.go'
const reset=`"UPDATE warehouse_stock SET quantity=0 WHERE sku='tea'"`
const query='"UPDATE warehouse_stock SET quantity=? WHERE sku=?"'
const read=`"SELECT quantity FROM warehouse_stock WHERE sku='tea'"`
const context='context.Background()'
const prepared=`stmt,err:=db.Prepare(${query}); must(err); defer stmt.Close(); `
const tx='tx,err:=db.Begin(); must(err); defer tx.Rollback(); '
const change=(id,body,qty=0,operation='UPDATE')=>({id,body,qty,operation,expect:'write'})
const idle=(id,body,expect='none')=>({id,body,qty:12,operation:'',expect})
const review=(id,body)=>({...change(id,body),expect:'review'})
export const cases=[
  idle('Row',`var n int; must(db.QueryRow(${read}).Scan(&n)); check(n)`,'read'),
  idle('ReadPrepared',`s,err:=db.Prepare(${read}); must(err); defer s.Close()
    var n int; must(s.QueryRowContext(${context}).Scan(&n)); check(n)`,'read'),
  idle('Prepare',prepared),
  idle('NoSQL',`must(db.PingContext(${context}))`),
  change('Reset',`exec(db.Exec(${reset}))`),
  change('Replace',`exec(db.Exec("INSERT OR REPLACE INTO warehouse_stock VALUES ('tea',3)"))`,3,'INSERT'),
  change('Delete',`exec(db.Exec("DELETE FROM warehouse_stock WHERE sku=?","tea"))`,null,'DELETE'),
  change('Placeholder',`exec(db.ExecContext(${context},${query},5,"tea"))`,5),
  change('Constant',`const prefix="UPDATE "; const relation="warehouse_stock"
    exec(db.Exec(prefix+relation+" SET quantity=0"))`),
  change('Multiple',`exec(db.Exec("SELECT 1;UPDATE warehouse_stock SET quantity=0"))`),
  change('Statement',prepared+'exec(stmt.Exec(3,"tea"))',3),
  change('Alias',prepared+`p:=stmt; exec(p.ExecContext(${context},6,"tea"))`,6),
  change('Transaction',tx+`exec(tx.Exec(${reset})); must(tx.Commit())`),
  change('Rollback',tx+`exec(tx.Exec(${reset})); must(tx.Rollback())`,12),
  change('InTransaction',`tx,err:=db.BeginTx(${context},nil); must(err); defer tx.Rollback()
    stmt,err:=tx.PrepareContext(${context},${reset}); must(err); defer stmt.Close()
    exec(stmt.Exec()); must(tx.Commit())`),
  change('Connection',`c,err:=db.Conn(${context}); must(err); defer c.Close()
    exec(c.ExecContext(${context},${reset}))`),
  change('Returning',`var n int; must(db.QueryRow(${reset}+" RETURNING quantity").Scan(&n))`),
  review('Dynamic','exec(db.Exec(command))'),
  review('UnknownPrepared','stmt,err:=db.Prepare(command); must(err); defer stmt.Close(); exec(stmt.Exec())'),
  review('FileName',`other,err:=sql.Open("sqlite3",name);must(err);defer other.Close();exec(other.Exec(${reset}))`),
  change('Indirect',`action:=db.Exec; exec(action(${reset}))`),
  change('MethodAlias',`action:=db.ExecContext; invoke:=action; exec(invoke(${context},${reset}))`),
  change('PreparedMethod',prepared+`invoke:=stmt.Exec; exec(invoke(6,"tea"))`,6),
  change('InterfaceMethod',`var r interface{Exec(string,...any)(sql.Result,error)}=db; invoke:=r.Exec;exec(invoke(${reset}))`),
  change('TextAlias',`cmd:=${reset}; query:=cmd; exec(db.Exec(query))`),
  review('ChangedCommand',`cmd:=${read};cmd=${reset};exec(db.Exec(cmd))`),
  review('FuncParam',`action:=db.Exec; f:=func(fn func(string,...any)(sql.Result,error)){exec(fn(${reset}))}; f(action)`),
  review('Reassigned',`s,err:=db.Prepare(${read});must(err);must(s.Close())
    s,err=db.Prepare(${reset});must(err);defer s.Close();exec(s.Exec())`),
  change('Interface',`var runner interface{Exec(string,...any)(sql.Result,error)}=db;exec(runner.Exec(${reset}))`)
]

export const probes=`package catalog
import ("database/sql";"context"; _ "github.com/mattn/go-sqlite3")

func must(err error){ if err!=nil {panic(err)} }
func exec(_ sql.Result,err error){must(err)}
func check(qty int){ if qty!=12 {panic("unexpected quantity")} }
${cases.map(c=>`func ${c.id}(command,name string){
    const filename="warehouse.db"
    db,err:=sql.Open("sqlite3",filename); must(err); defer db.Close()
    ${c.body}
}`).join('\n')}
`
