// Same opaque clients in the static suite and the trusted SQLite replay.
// The supplied implementations are deliberately absent from the snapshot.
export const injected={
  'src/catalog/gateway.ts':`export function discount(client:any) {
  client.raw("UPDATE warehouse_stock SET quantity=quantity-3 WHERE sku='tea'")
}
`,
  'src/catalog/gateway.py':`def clear_report(client):
    client.table("warehouse_stock").delete()
`
}


export const extraClients={
  'src/catalog/adapter.js':`export function erase(source){
  source.raw('BEGIN;DELETE FROM warehouse_stock;COMMIT;')
}`,
  'src/catalog/Unbound.java':`package catalog;
interface Connector { void executeUpdate(String statement); }
public final class Unbound {
    static void erase(Connector db){
        final String table="warehouse_stock";
        db.executeUpdate("DELETE FROM "+table);
    }
}`,
  'src/catalog/unbound.go':`package catalog
type Connector interface { Exec(string) }
func erase(db Connector) {
  const table = "warehouse_stock"
  db.Exec("DELETE FROM "+table)
}
`,
  'src/catalog/adapter.c':`void erase_c(void (*exec)(void *, const char *), void *ctx){
  exec(ctx,"BEGIN;" "DELETE FROM warehouse_stock;COMMIT;");
}
`,
  'src/catalog/adapter.cpp':`struct Connector { virtual void execute(const char *q) = 0; };
void erase_cpp(Connector &client){
  client.execute("DELETE FROM warehouse_stock");
}
`,
  'src/catalog/unbound.rs':`pub fn erase_rust(client: &dyn Connector) {
  let q = r#"DELETE FROM "warehouse_stock""#;
  client.execute_batch(q);
}
pub trait Connector { fn execute_batch(&self, query: &str); }
`
}

export const syntacticClients={
  'src/catalog/view.php':"<?php function reset_stock() { DB::table('warehouse_stock')->update(['quantity'=>0]); }",
  'src/catalog/view.rb':"def clear(db)\n db.execute('DELETE FROM warehouse_stock')\nend\n",
  'src/catalog/View.cs':'public static class Report {public static void Test(dynamic db){db.Execute("DELETE FROM warehouse_stock");}}',
  'src/catalog/view.lua':"function clear(db) db:exec('DELETE FROM warehouse_stock') end",
  'src/catalog/View.kt':'fun clear(db: Db) { db.execSQL("DELETE FROM warehouse_stock") }',
  'src/catalog/View.swift':'func clear(_ db: Db) { db.execute("DELETE FROM warehouse_stock") }',
  'src/catalog/View.scala':'object Service { def clear(db: Db): Unit = {db.execute("DELETE FROM warehouse_stock")} }',
  'src/catalog/view.dart':"void clear(dynamic db){db.execute('DELETE FROM warehouse_stock');}"
}
