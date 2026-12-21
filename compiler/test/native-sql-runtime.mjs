// Use the same SQLite header and amalgamation as the pinned Go oracle.
// The main application and the static analyzer do not load this driver.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {gunzipSync} from 'node:zlib'
import {root} from './fixture.mjs'
import {json} from '../snapshot.mjs'
import {nativeSQL} from './native-sql-cases.mjs'
import {compare} from './database-oracle.mjs'

export function verifyNativeSQL({driver,run,save,model,dir}){
  const header=fs.readFileSync(path.join(driver,'sqlite3-binding.h'))
  assert.deepEqual(header,gunzipSync(fs.readFileSync(path.join(root,'compiler/adapters/extra/sqlite3.h.gz'))))
  save('include/sqlite3.h',header)
  run('cc',['-std=gnu11','-O0','-c',path.join(driver,'sqlite3-binding.c'),'-o','sqlite.o'])
  for(const suite of nativeSQL){
    const {file,ext,cases}=suite
    const harness='probe.'+ext
    save(harness,`#include "${file}"
#include "native-sql-oracle.h"
int main(void){
    sqlite3 *base=NULL;
    assert(sqlite3_open("warehouse.db",&base)==SQLITE_OK);
    printf("%s\\n",sqlite3_libversion());
    assert(sqlite3_auto_extension((void (*)(void))install)==SQLITE_OK);
    ${cases.map(c=>`test_case(base,"${c.id}",${c.id});`).join('\n    ')}
    assert(sqlite3_close(base)==SQLITE_OK);
    sqlite3_reset_auto_extension();
    return 0;
}
`)
    run(ext==='c'?'cc':'c++',[ext==='c'?'-std=c17':'-std=c++17','-Iinclude',
      '-I'+path.join(root,'compiler/test'),'-Wall','-Werror',harness,'sqlite.o','-ldl','-lpthread','-lm','-o','run_native'])
    const lines=run('./run_native',[]).split('\n')
    const sqlite=lines.shift()
    const {summary,records}=compare(model,suite,c=>{
      const [id,operation,hook,locks,balance]=lines.shift().split('\t')
      assert.equal(hook,c.base==='miss'?'':operation,id)
      assert.equal(Number(locks),c.base==='rollback'?1:0,id)
      return {id,operation,hook,reserved:Number(locks),remaining:JSON.parse(balance)}
    })
    assert.deepEqual(lines,[])
    fs.writeFileSync(path.join(dir,ext+'-sql-runtime.json'),json({ext,sqlite,summary,records}))
    console.log('PASS',ext,'SQLite',sqlite,'trace, update hook and final balance',json(summary).trim())
  }
}
