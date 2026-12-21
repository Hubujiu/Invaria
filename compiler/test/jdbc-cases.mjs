// Trusted Java bodies. Static analysis and the SQLite oracle receive exactly
// the same source. A rollback still fires the driver's row update listener.
export const file='src/catalog/Probes.java'
export const table='src/ledger/models.py#Stock'
const reset='"UPDATE warehouse_stock SET quantity=0 WHERE sku=\'tea\'"'
const read='"SELECT quantity FROM warehouse_stock WHERE sku=\'tea\'"'
const parameterized='"UPDATE warehouse_stock SET quantity=? WHERE sku=?"'
const statement='var s=db.createStatement(); '
const prepared=`var p=db.prepareStatement(${parameterized}); p.setInt(1,4); p.setString(2,"tea"); `
const change=(id,body,qty=0,operation='UPDATE')=>({id,body,qty,operation,expect:'write'})
const idle=(id,body,expect='none')=>({id,body,qty:12,operation:'',expect})
const review=(id,body)=>({...change(id,body),expect:'review'})
export const cases=[
  idle('read',statement+`try(var r=s.executeQuery(${read})){assert r.next()&&r.getInt(1)==12;}`,'read'),
  idle('query',`String key="tea";
        try(var p=db.prepareStatement("SELECT quantity FROM warehouse_stock WHERE sku=?")) {
            p.setString(1,key);
            try(var r=p.executeQuery()){assert r.next()&&r.getInt(1)==12;}
        }`,'read'),
  idle('prepare',prepared+'p.close();'),
  idle('addOnly',statement+`s.addBatch(${reset}); s.close();`),
  idle('cancel',prepared+'p.addBatch();p.clearBatch();p.close();'),
  change('statement',statement+`s.executeUpdate(${reset});`),
  change('execute',`db.createStatement().execute(${reset});`),
  change('insert',statement+`s.executeUpdate("INSERT OR REPLACE INTO warehouse_stock(sku,quantity) VALUES ('tea',7)");`,7,'INSERT'),
  change('remove',statement+`s.executeUpdate("DELETE FROM warehouse_stock");`,null,'DELETE'),
  change('removeOne',statement+`s.executeUpdate("DELETE FROM warehouse_stock WHERE sku='tea'");`,null,'DELETE'),
  change('parameterized',prepared+'p.executeUpdate();',4),
  change('alias',prepared+'PreparedStatement alias=p;alias.execute();',4),
  change('chained',`db.prepareStatement(${reset}).execute();`),
  change('commit','db.setAutoCommit(false); '+prepared+'p.executeUpdate();db.commit();',4),
  change('rollback','db.setAutoCommit(false); '+prepared+'p.executeUpdate();db.rollback();',12),
  change('constant',`final String prefix="UPDATE "; final String table="warehouse_stock";
        db.createStatement().execute(prefix+table+" SET quantity=0");`),
  change('textBlock',`try(var p=db.prepareStatement("""
            UPDATE main.warehouse_stock
            SET quantity=0 WHERE sku='tea'
            """)) { p.executeUpdate(); }`),
  change('localConnection',`Connection second=db; second.createStatement().execute(${reset});`),
  review('dynamicText',statement+'s.executeUpdate(sql);'),
  review('dynamicPrepared','db.prepareStatement(sql).execute();'),
  review('unknownClient',`try(var other=DriverManager.getConnection(url)){other.createStatement().execute(${reset});}`),
  change('statementBatch',statement+`s.addBatch(${reset}); s.executeBatch();`),
  change('preparedBatch',`var p=db.prepareStatement(${reset});p.addBatch();p.executeBatch();`),
  change('indirect',`var p=db.prepareStatement(${reset}); java.util.concurrent.Callable<Integer> fn=p::executeUpdate; fn.call();`),
  change('batchAlias',statement+`Statement alias=s; s.addBatch(${reset}); int[] result=alias.executeBatch();`),
  change('resourceBatch',`try(var p=db.prepareStatement(${parameterized})) {
            p.setInt(1,5); p.setString(2,"tea"); p.addBatch(); p.executeBatch();
        }`,5),
  change('batchAfterClear',statement+`s.addBatch("DELETE FROM warehouse_stock");s.clearBatch();s.addBatch(${reset});s.executeBatch();`),
  change('stableText',`String text=${reset}; String other=text; db.createStatement().executeUpdate(other);`),
  idle('clearedBatch',statement+`s.addBatch(${reset});s.clearBatch();s.executeBatch();`),
  idle('emptyBatch',statement+`s.executeBatch();`),
  review('dynamicBatch',statement+'s.addBatch(sql);s.executeBatch();'),
  review('conditionalBatch',statement+`if(!sql.isEmpty())s.addBatch(${reset});s.executeBatch();`),
  review('loopBatch',statement+`for(int i=0;i<1;i++){s.addBatch(${reset});}s.executeBatch();`),
  review('rebound',`var p=db.prepareStatement(${read}); p=db.prepareStatement(${reset}); p.execute();`)
]

export const probes=`package catalog;
import java.sql.*;
public final class Probes {
    private static final String URL="jdbc:sqlite:"+"warehouse.db";
${cases.map(({id,body})=>`    public static void ${id}(String sql,String url) throws Exception {
        try(var db=DriverManager.getConnection(URL)) {
            ${body}
        }
    }`).join('\n')}
}
`

export function sites(model,id,source=file) {
  const fn=model.facts.symbols.find(s=>s.id===source+'#'+id)
  if(!fn)throw Error('Missing method '+id)
  const effects=model.facts.accesses.filter(a=>a.from===fn.id)
  const issues=model.diagnostics.filter(d=>d.file===source&&d.line>=fn.line&&d.line<=fn.end)
  const kind=issues.some(d=>d.status==='unknown')?'review':effects.some(a=>a.kind==='write')?'write':effects.length?'read':'none'
  return {effects,issues,kind}
}
