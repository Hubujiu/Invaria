// Versions are made from reviewed examples, never from data in a candidate PR.
export const standalone = ['c','cpp','rust','csharp','kotlin','scala','swift','php','ruby','lua','dart']
export const additional = [...standalone,'interop','bridge','django','hybrid','sqlite','cgo']

export function variations(lang, original) {
  let base = original, before = 'return ', start = 'cache[', write, escape
  if (lang === 'c' || lang === 'cpp') {
    base = '#include "../ledger/data.' + (lang==='cpp'?'hpp':'h') + '"\n' + original
    const ref = lang==='cpp'?'ledger::Stock':'Stock'
    write = (lang==='cpp'?'auto &cache = ':'int *cache = ') + ref + ';\ncache[sku] = 0;'
    escape = 'inspect('+ref+');'
  } else if (lang === 'rust') {
    base = 'use crate::ledger::Stock as units;\n' + original
    before = 'Reserve('
    write = 'let cache = &units;\ncache[sku].store(0, std::sync::atomic::Ordering::SeqCst);'
    escape = 'std::hint::black_box(&units);'
  } else if (lang === 'interop') {
    base = original.replace('extern "C" {', 'extern "C" {\n    #[link_name = "Stock"]\n    static mut RAW: [i32; 2];')
    before = 'unsafe {'
    start = 'RAW['
    write = 'unsafe { RAW[sku as usize] = 0; }'
    escape = 'std::hint::black_box(&raw mut RAW);'
  } else if (lang === 'cgo') {
    base=original.replace('*/','extern int Stock[2];\n*/')
    start='C.Stock['
    write='C.Stock[sku] = 0'
    escape='p := &C.Stock[sku]\n_ = p'
  } else if (lang === 'sqlite') {
    base = 'import sqlite3\n' + original
    start = 'db.execute('
    const sql = '"UPDATE Stock SET quantity = 0 WHERE sku = ?"'
    write = 'db = sqlite3.connect("warehouse.db")\ntry:\n    with db:\n        db.execute('+sql+', (sku,))\nfinally:\n    db.close()'
    escape = write.replace(sql,'"SELECT quantity FROM Stock WHERE sku = ?" if qty > 0 else "DELETE FROM Stock WHERE sku = ?"')
  } else if (lang === 'django') {
    base = 'from ledger.models import Stock as Item\n' + original
    write = 'cache = Item.objects.filter(pk=sku)\ncache.update(quantity=0)'
    start = 'update('
    escape = 'getattr(Item.objects.filter(pk=sku), "count" if qty > 0 else "delete")()'
  } else if (lang === 'bridge' || lang === 'hybrid') {
    base = original.replace('reserve = library.Reserve',
      'cache = (ffi.c_int32 * 2).in_dll(library, "Stock")\nreserve = library.Reserve')
    write = 'cache[sku] = 0'
    escape = 'memoryview(cache)'
  } else if (lang === 'csharp') {
    write = 'var cache = Ledger.Stock;\ncache[sku] = 0;'
    escape = 'System.GC.KeepAlive(Ledger.Stock);'
  } else if (lang === 'kotlin') {
    base = original.replace('import inventory', 'import ledger.Stock as units\nimport inventory')
    write = 'val cache = units\ncache[sku] = 0'
    escape = 'listOf(units)'
  } else if (lang === 'scala') {
    before = 'Inventory.Reserve'
    start = 'cache('
    write = 'val cache = Ledger.Stock\ncache(sku) = 0'
    escape = 'List(Ledger.Stock)'
  } else if (lang === 'swift') {
    start = 'Ledger.Stock['
    write = 'Ledger.Stock[sku] = 0'
    escape = 'Ledger.Stock.withUnsafeMutableBufferPointer { _ in }'
  } else if (lang === 'php') {
    base = original.replace('require_once', "require_once __DIR__ . '/../ledger/Data.php';\nrequire_once")
    start = '$cache['
    write = '$cache = &Ledger::$Stock;\n$cache[$sku] = 0;'
    escape = 'array_walk(Ledger::$Stock, static function (&$n) {});'
  } else if (lang === 'ruby') {
    base = "require_relative '../ledger/data'\n" + original
    before = 'Inventory.Reserve'
    write = 'cache = Ledger::Stock\ncache[sku] = 0'
    escape = 'Ledger::Stock.each { |n| n }'
  } else if (lang === 'lua') {
    before = 'return inventory.'
    base = 'local ledger = require("ledger.data")\n' + original
    write = 'local cache = ledger.Stock\ncache[sku] = 0'
    escape = 'tostring(ledger.Stock)'
  } else if (lang === 'dart') {
    base = "import '../ledger/data.dart' as ledger;\n" + original
    write = 'final cache = ledger.Stock;\ncache[sku] = 0;'
    escape = 'List.of(ledger.Stock);'
  }
  const insertion = base.lastIndexOf(before)
  if (insertion < 0) throw Error('Missing checkout body for ' + lang)
  const indent = base.slice(0,insertion).split('\n').at(-1)
  const add = text => base.slice(0,insertion) + text.split('\n').join('\n'+indent) + '\n'+indent+base.slice(insertion)
  const direct = add(write)
  let uncertain = add(escape)
  if (lang==='c' || lang==='cpp') uncertain = 'static void inspect(int *units) { (void)units; }\n' + uncertain
  const prefix = direct.slice(0,direct.indexOf(start)).split('\n')
  return { direct, uncertain, privateCall:original.replaceAll('Reserve','Hold'),
    line:prefix.length, column:prefix.at(-1).length+1 }
}

// Insert a real, type-correct new operation into checkout. Each write uses a
// local alias so the check must bind symbols, not look for a particular spelling.
export function variants(file, body) {
  let src, write, unknown
  if (/\.[jt]s$/.test(file)) {
    src = "import { Stock as units } from '../ledger/data." + file.split('.').at(-1) + "'\n" + body
    write = "const cache = units\n  cache.set(sku, 0)"
    unknown = "const op = qty > 0 ? 'delete' : 'has'\n  units[op](sku)"
  } else if (file.endsWith('.py')) {
    src = 'from ledger.data import Stock as units\n' + body
    write = 'cache = units\n    cache[sku] = 0'
    unknown = 'getattr(units, sku)()'
  } else if (file.endsWith('.java')) {
    src = body
    write = 'var cache = ledger.Data.Stock;\n        cache.put(sku, 0);'
    unknown = 'ledger.Data.Stock.entrySet();'
  } else {
    src = body.replace('import "inventory"', 'import "inventory"\nimport "ledger"')
    write = 'cache := ledger.Stock\n\tcache[sku] = 0'
    unknown = 'forward(ledger.Stock)'
  }
  const insert = text => src.replace(/^([ \t]+)return /m, '$1' + text + '\n$1return ')
  const direct = insert(write)
  const uncertain = insert(unknown) + (file.endsWith('.go') ? '\nfunc forward(any) {}\n' : '')
  const index = direct.indexOf('cache.', direct.indexOf('cache')+1)
  const site = direct.slice(0,index === -1 ? direct.indexOf('cache[') : index).split('\n')
  return { direct, uncertain, privateCall: body.replaceAll('Reserve','Hold'), line: site.length, column: site.at(-1).length+1 }
}
