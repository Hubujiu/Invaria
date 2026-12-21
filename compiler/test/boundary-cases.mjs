// Shared only by trusted tests, never loaded from a target repository.
import path from 'node:path'
import {root} from './fixture.mjs'
import {snapshot,json} from '../snapshot.mjs'
import {cases,clientFile,specimen} from './kysely-cases.mjs'

export const projects=['native','dispatch','sqlalchemy','jdbc']
export function fixture(id) {
  const dir=path.join(root,'examples/boundaries',id)
  const input=snapshot(dir)
  const file={native:'src/catalog/available.c',dispatch:'src/orders/Checkout.java',sqlalchemy:clientFile,
    jdbc:'src/catalog/Report.java'}[id]
  const source=input.sources[file]
  const actor=file.split('/')[1], policy=JSON.parse(input.policy)
  policy.modules.inventory=[policy.modules.inventory,policy.modules[actor]]
  delete policy.modules[actor]
  const relaxation={'invaria.json':json(policy)}
  let bad,unknown,kind
  if(id==='native') {
    bad=source.replace('#if FAST\n','#if FAST\n    DEBIT(sku, 1);\n')
    unknown=source+`
int ReadUsing(int (*read_item)(int *)) {
    return read_item(Stock);
}
`
    kind='macro'
    const options=JSON.parse(input.analysis)
    delete options.clang.variants
    delete options.rust.variants
    // Change only analysis settings. Dropping the failing variant must
    // require review, even though the author's proposed run is green.
    delete relaxation['invaria.json']
    relaxation['invaria.analysis.json']=json(options)
  } else if(id==='dispatch') {
    bad=source.replace('        final String action',`        var field = ledger.Data.class.getField("Stock");
        ((java.util.Map<?, ?>) field.get(null)).clear();
        final String action`)
    unknown=source.replace('int qty)','int qty, String mode)').replace('"Res" + "erve"',
      '"Hold".equals(mode) ? "Hold" : "Reserve"')
    kind='reflection'
  } else if(id==='jdbc') {
    const sql='"UPDATE warehouse_stock SET quantity=0 WHERE sku=?"'
    bad=source.replace('            query.setString',`            try (var reset = db.prepareStatement(${sql})) {
                reset.setString(1, sku);
                reset.executeUpdate();
            }
            query.setString`)
    unknown=bad.replace('remaining(String sku)','remaining(String sku, boolean clear)')
      .replace(sql,'clear ? '+sql+' : "SELECT quantity FROM warehouse_stock WHERE sku=?"')
      .replace('reset.executeUpdate()','reset.execute()')
    kind='framework'
  } else {
    bad=source+specimen(cases.find(c=>c.id==='debit'))
    unknown=source+specimen(cases.find(c=>c.id==='runtimeName'))
    kind='framework'
  }
  return {dir,input,file,actor,source,bad,unknown,kind,relaxation}
}
