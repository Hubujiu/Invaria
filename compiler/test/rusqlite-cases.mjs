// The same file bytes go to the resolver and the offline Rust compiler.
// The engine trace proves execution. The update hook counts actual rows,
// including rollbacks, and an independent second engine checks persistence.
export const file='src/catalog/probes.rs'
const read=`"SELECT quantity FROM warehouse_stock WHERE sku='tea'"`
const reset=`"UPDATE warehouse_stock SET quantity=0 WHERE sku='tea'"`
const returning=`"UPDATE warehouse_stock SET quantity=0 WHERE sku='tea' RETURNING quantity"`
const update=`"UPDATE warehouse_stock SET quantity=?1 WHERE sku=?2"`
const insert=`"INSERT OR REPLACE INTO warehouse_stock VALUES ('tea',3)"`
const param=`let mut stmt=db.prepare(${update})?;`
const rows=`let mut stmt=db.prepare(${returning})?;`
const qty=`|r| r.get::<_, i32>(0)`
const tx=`let tx=db.transaction()?;`
const open='let mut db=Db::open("warehouse.db")?;'
const change=(id,body,qty=0,operation='UPDATE',init=open)=>({id,body,qty,operation,expect:'write',init})
const idle=(id,body,expect='none')=>({id,body,qty:12,operation:'',expect,init:open})
const review=(id,body,init=open)=>({...change(id,body,0,'UPDATE',init),expect:'review'})

export const cases=[
  idle('available',`db.query_row(${read}, [], ${qty})?;`,'read'),
  idle('read_prepared',`let mut stmt=db.prepare(${read})?; stmt.query_one([], ${qty})?;`,'read'),
  idle('read_next',`let mut stmt=db.prepare(${read})?; let mut iter=stmt.query([])?; iter.next()?;`,'read'),
  idle('read_mapped',`let mut stmt=db.prepare_cached(${read})?; let _v=stmt.query_map([],${qty})?.collect::<Result<Vec<_>>>()?;`,'read'),
  idle('read_tx',`${tx} tx.query_row(${read}, [], ${qty})?; tx.commit()?;`,'read'),
  idle('scalar','db.query_row("SELECT 1", [], |r| r.get::<_, i32>(0))?;'),
  idle('opened','let _changes=db.changes();'),
  idle('prepare_only',param),
  idle('cached_only',`let _s=db.prepare_cached(${reset})?;`),
  idle('no_step',`${rows} let _rows=stmt.query([])?;`),
  idle('no_map_step',`${rows} let _mapped=stmt.query_map([],${qty})?;`),
  idle('raw_no_step',`${rows} let _pending=stmt.raw_query();`),
  idle('drop_rows',`${rows} let pending=stmt.query([])?; drop(pending);`),
  idle('bind_only',`${param} stmt.raw_bind_parameter(1, 7)?; stmt.raw_bind_parameter(2, "tea")?;`),
  idle('idle_tx',`${tx} let _s=tx.prepare(${reset})?;`),
  change('direct',`db.execute(${reset}, [])?;`),
  change('replace',`db.execute(${insert}, [])?;`,3,'INSERT'),
  change('erase',`db.execute("DELETE FROM warehouse_stock WHERE sku=?1", ["tea"])?;`,null,'DELETE'),
  change('parameters',`db.execute(${update}, params![5, "tea"])?;`,5),
  change('named',`db.execute("UPDATE warehouse_stock SET quantity=:n WHERE sku=:sku", named_params!{":n": 6, ":sku": "tea"})?;`,6),
  change('nested_parameter',`db.execute(${update}, rusqlite::params![i32::from(7_i16), "tea"])?;`,7),
  change('raw',`db.execute(r##"UPDATE "warehouse_stock" SET "quantity"=0"##, [])?;`),
  change('escaped',String.raw`db.execute("UPDATE \"warehouse_stock\"\nSET quantity=0", [])?;`),
  change('aliased',`let conn=&db; let query=${reset}; let alias=query; conn.execute(alias, [])?;`),
  change('constant',`const RESET:&str=${reset}; db.execute(RESET, [])?;`),
  change('batch',`db.execute_batch("SELECT 1; UPDATE warehouse_stock SET quantity=0;")?;`),
  change('prepared',`${param} stmt.execute(params![4, "tea"])?;`,4),
  change('cached',`let mut stmt=db.prepare_cached(${reset})?; stmt.execute([])?;`),
  change('reborrow',`${param} let other=&mut stmt; other.execute((8,"tea"))?;`,8),
  change('raw_bind',`${param} stmt.raw_bind_parameter(1, 7)?; stmt.raw_bind_parameter(2,"tea")?; stmt.raw_execute()?;`,7),
  change('insert_statement',`db.prepare(${insert})?.insert([])?;`,3,'INSERT'),
  change('tx',`${tx} tx.execute(${reset}, [])?; tx.commit()?;`),
  change('rollback',`${tx} tx.execute(${reset}, [])?; tx.rollback()?;`,12),
  change('implicit_rollback',`${tx} tx.execute(${reset}, [])?;`,12),
  change('savepoint',`let mut tx=db.transaction()?; let p=tx.savepoint()?; p.execute_batch(${reset})?; p.commit()?; tx.commit()?;`),
  change('tx_prepared',`let tx=db.unchecked_transaction()?; { let mut s=tx.prepare(${update})?; s.execute((6,"tea"))?; } tx.commit()?;`,6),
  change('returning',`db.query_row(${returning}, [], ${qty})?;`),
  change('exists',`${rows} stmt.exists([])?;`),
  change('next',`${rows} let mut iter=stmt.query([])?; iter.next()?;`),
  change('raw_step',`${rows} let mut iter=stmt.raw_query(); iter.next()?;`),
  change('next_mapped',`${rows} let mapped=stmt.query_map([], ${qty})?; let mut alias=mapped; alias.next().unwrap()?;`),
  change('mapped_collect',`${rows} let _v=stmt.query_map([],${qty})?.collect::<Result<Vec<_>>>()?;`),
  change('for_rows',`${rows} for row in stmt.query_map([], ${qty})? { let _n=row?; }`),
  change('open_flags',`db.execute(${reset}, [])?;`,0,'UPDATE',`let db=Db::open_with_flags("warehouse.db", rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)?;`),
  change('qualified',`rusqlite::Connection::open("warehouse.db")?.execute(${reset}, [])?;`,0,'UPDATE',''),
  change('unwrapped',`db.prepare(${reset}).expect("prepared").execute([]).unwrap();`,0,'UPDATE',`let db=Db::open("warehouse.db").unwrap();`),
  change('method',`Db::execute(&db, ${reset}, [])?;`),
  change('rule',`debit!(db, ${reset})?;`),
  review('dynamic','db.execute(command, [])?;'),
  review('dynamic_prepare','let mut stmt=db.prepare(command)?; stmt.execute([])?;'),
  review('file_name',`db.execute(${reset}, [])?;`,'let db=Db::open(name)?;'),
  review('unknown_batch','db.execute_batch(command)?;'),
  change('changed_text',`let mut q=${read}; q=${reset}; db.execute(q, [])?;`),
  change('changed_statement',`let mut stmt=db.prepare(${read})?; stmt=db.prepare(${reset})?; stmt.execute([])?;`),
  review('unknown_receiver',`let execute=|c:&Db| c.execute(command, []); execute(&db)?;`),
  review('callback',`let submit=|q:&str| db.execute(q, []); submit(command)?;`),
  review('choice',`let q=if command.is_empty(){ ${read} }else{ ${reset} }; db.execute(q, [])?;`),
  review('formatted',`db.execute(&format!("UPDATE {} SET quantity=0", "warehouse_stock"), [])?;`),
  change('no_rows',`db.execute("UPDATE warehouse_stock SET quantity=0 WHERE sku='absent'", [])?;`,12),
  change('indirect',`let exec=Db::execute; let action=exec; action(&db, ${reset}, [])?;`),
  change('generic_fn',`let apply=Db::execute::<()>; apply(&db, ${reset}, ())?;`),
  change('injected',`let run=|c:&Db| c.execute(${reset}, []); run(&db)?;`),
  change('query_closure',`let run=|q:&str| db.execute(q, []); run(${reset})?;`),
  change('bind_closure',`let run=|c:&Db, q:&str| c.execute(q, []); run(&db, ${reset})?;`),
  change('macro_argument',`db.query_row("SELECT ?", params![db.execute(${reset}, [])? as i64], ${qty})?;`),
  change('named_argument',`db.query_row("SELECT :n", named_params!{":n": db.execute(${reset}, [])? as i64}, ${qty})?;`),
  change('await_step',`${rows} let mut iter=stmt.query([])?; while let Some(row)=iter.next()? { let _n:i32=row.get(0)?; }`),
  change('literal_index',`db.execute("UPDATE warehouse_stock SET quantity=?1 WHERE sku='tea' AND '?2'='?2' /* ?4 */", [2])?;`,2),
  review('aliased_mutation',`let mut stmt=db.prepare(${read})?; let other=&mut stmt; *other=db.prepare(${returning})?; stmt.query_row([], ${qty})?;`),
  review('replacement',`let mut stmt=db.prepare(${read})?; let _old=std::mem::replace(&mut stmt,db.prepare(${returning})?); stmt.query_row([], ${qty})?;`),
  review('shared_callback',`let run=|q:&str| db.execute_batch(q); run(${read})?; run(${reset})?;`),
  idle('query_inert',`let mut stmt=db.prepare_cached(command)?; let _it=stmt.query([])?;`),
  idle('idle_parameter',`let _unused=Db::execute::<()>;`),
  // Preserve historical positions above. Probe literal products, shadows,
  // indirect submissions and expression evaluation through real macros.
  change('tuple_shadow',`let q=${read}; let (q, _)=(${reset},1); db.execute_batch(q)?;`),
  change('nested_shadow',`let q=${read}; let (_,(_,q))=((1,2),(0,${reset})); db.execute_batch(q)?;`),
  change('array_shadow',`let q=${read}; let [q, _]=[${reset},command]; db.execute_batch(q)?;`),
  change('rest_shadow',`let q=${read}; let [..,q]=[command,${reset}]; db.execute_batch(q)?;`),
  change('mut_shadow',`let q=${read}; let (mut q, _)=(${reset},1); db.execute_batch(q)?;`),
  change('pair_client',`let (c,q)=(&db,${reset}); c.execute(q, [])?;`),
  change('inner_constant',`let inner_q=${read}; { #[allow(non_upper_case_globals)] const inner_q:&str=${reset}; db.execute_batch(inner_q)?; }`),
  change('forward_constant',`let outer_q=${read}; { db.execute_batch(outer_q)?; #[allow(non_upper_case_globals)] const outer_q:&str=${reset}; }`),
  change('ref_execute',`let action=Db::execute; let alias=&action; alias(&db, ${reset}, [])?;`),
  change('ref_open',`let factory=&Db::open; let c=factory("warehouse.db")?; c.execute_batch(${reset})?;`,0,'UPDATE',''),
  change('tuple_factory',`let (f,path)=(Db::open,"warehouse.db"); let c=f(path)?; c.execute_batch(${reset})?;`,0,'UPDATE',''),
  change('typed_open',`type LocalDb = Db; let c=LocalDb::open("warehouse.db")?; c.execute_batch(${reset})?;`,0,'UPDATE',''),
  change('alias_closure',`let submit=|q:&str| db.execute(q, []); let saved=submit; saved(${reset})?;`),
  change('ref_closure',`let submit=|c:&Db,q:&str| c.execute(q, []); let saved=&submit; saved(&db,${reset})?;`),
  change('immediate_closure',`(|q:&str| db.execute_batch(q))(${reset})?;`),
  change('concat_sql',`db.execute_batch(concat!("UPDATE warehouse_stock ", r#"SET quantity=0"#))?;`),
  change('generic_argument',`let _=params![db.execute::<_>(${reset}, [])? as i64];`),
  change('generic_statement',`let mut s=db.prepare(${reset})?; let _=params![s.execute::<()>(())? as i64];`),
  change('generic_ufcs',`let _=params![Db::execute::<_>(&db,${reset}, [])? as i64];`),
  change('generic_chain',`let _=params![Db::open::<&str>("warehouse.db")?.execute::<()>(${reset}, ())? as i64];`,0,'UPDATE',''),
  change('closure_argument',`let q=${reset}; let _=params![(|s:&str| db.execute(s, []))(q)? as i64];`),
  {...change('macro_shadow',`let q=${reset}; submit!(db,q)?;`),before:`macro_rules! submit {
    ($db:ident,$q:expr) => {{let q="SELECT 1"; $db.execute_batch($q)}};
}
macro_rules! forward { ($db:ident,$q:expr) => {submit!($db,$q)}; }
`},
  change('macro_forward',`let q=${reset}; forward!(db,q)?;`),
  review('dynamic_tuple',`let q=${read}; let (q, _)=(command,1); db.execute_batch(q)?;`),
  review('dynamic_ref_open',`let factory=&Db::open; let c=factory("warehouse.db")?; c.execute_batch(command)?;`,''),
  review('mutable_factory',`let mut f=Db::open; let c=f("warehouse.db")?; c.execute_batch(command)?;`,''),
  review('helper_factory',`let (f,)=(&Db::open,); f("warehouse.db")?.execute_batch(command)?;`,''),
  review('dynamic_type',`type Local = rusqlite::Connection; let c=Local::open("warehouse.db")?; c.execute_batch(command)?;`,''),
  review('raw_binding',`let r#conn=&db; conn.execute_batch(command)?;`),
  review('raw_use',`let conn=&db; r#conn.execute_batch(command)?;`),
  review('raw_parameter',`let run=|r#c:&Db| c.execute_batch(command); run(&db)?;`),
  review('indirect_mutation',`let mut q=${read}; let alias=&mut q; let other=alias; *other=${reset}; db.execute_batch(q)?;`),
  review('borrow_parens',`let mut q=${read}; let other=&mut (q); *other=${reset}; db.execute_batch(q)?;`),
  review('borrow_statement',`let mut s=db.prepare(${read})?; let other=&mut (s); *other=db.prepare(${returning})?; s.query_row([], ${qty})?;`),
  review('macro_mutation',`let mut q=${read}; let _=matches!({q=${reset}; true},true); db.execute_batch(q)?;`),
  review('conditional_statement',`let mut s=db.prepare(${read})?; if !command.is_empty(){s=db.prepare(${returning})?;} s.query_row([], ${qty})?;`),
  review('copied_closure',`let run=|q:&str| db.execute_batch(q); let alias=&run; run(${read})?; alias(${reset})?;`),
  idle('restore_text',`let mut q=${reset}; q=${read}; db.query_row(q, [], ${qty})?;`,'read'),
  idle('restore_statement',`let mut s=db.prepare(${reset})?; s=db.prepare(${read})?; s.query_row([], ${qty})?;`,'read'),
  idle('read_alias',`let (c,q)=(&db,${read}); c.query_row(q, [], ${qty})?;`,'read'),
  idle('macro_private',`let q=${read}; submit!(db,q)?;`,'read'),
  idle('no_submission',`let q=${reset}; let (c,q)=(&db,q); let _stmt=c.prepare(q)?;`),
  // A guard executes before its arm. Only the pattern introduces bindings
  // visible to both the guard and its result expression.
  change('guard_literal',`match 1 { _ if db.execute_batch(${reset}).is_ok()=>(), _=>() }`),
  review('guard_shadow',`let q=${read}; match Some(command){Some(q) if db.execute_batch(q).is_ok()=>(), _=>() }`),
  review('guard_outer',`match 1 { _ if db.is_autocommit()=>db.execute_batch(command)?, _=>() }`),
  change('macro_guard',`match 1 { _ if submit!(db,${reset}).is_ok()=>(), _=>() }`),
  change('guard_closure',`match 1 { _ if (|q:&str| db.execute_batch(q).is_ok())(${reset})=>(), _=>() }`),
  idle('guard_read',`match 1 { _ if db.execute_batch(${read}).is_ok()=>(), _=>() }`,'read'),
  idle('guard_after',`let q=${read}; match Some(command){Some(q) if q.is_empty()=>(), _=>() }; db.execute_batch(q)?;`,'read'),
  idle('guard_let',`let q=${read}; match 1 { _ if { let q=command; q.is_empty() }=>(), _=>db.execute_batch(q)? }`,'read')
]

export const probes=`use rusqlite::{Connection as Db, Result, params, named_params};
macro_rules! debit { ($c:ident, $sql:expr) => { $c.execute($sql, []) }; }
${cases.map(c=>`${c.before??''}pub fn ${c.id}(command:&str, name:&str) -> Result<()> {
    ${c.init?c.init+'\n    ':''}${c.body}
    Ok(())
}`).join('\n')}
`
