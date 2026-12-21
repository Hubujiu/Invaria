// Test-only oracle. No arguments, no PR revision, no classpath from a project.
// Run the fixed sources through javac, outside the gate or a model reader.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {execFileSync} from 'node:child_process'
import {compilerDriver} from './drivers.mjs'
import {handleFixture,openReceivers} from './handle-cases.mjs'
import {snapshot} from '../snapshot.mjs'

export function handleObservations() {
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-jvm-observe-'))
  try {
    const {sources,policy,guide,cases}=handleFixture()
    for(const [file,body] of Object.entries({...sources,'invaria.json':policy,'guide.json':guide,'Compile.java':compilerDriver})) {
      const target=path.join(cwd,file)
      fs.mkdirSync(path.dirname(target),{recursive:true})
      fs.writeFileSync(target,body)
    }
    const input=snapshot(cwd)
    assert.deepEqual(input.sources,sources)
    fs.mkdirSync(path.join(cwd,'classes'))
    const invoke=cases.map(({id})=>`        check("${id}",orders.Checkout::${id},new Worker());`)
    // The same method can be reached with a different runtime receiver.
    for(const id of openReceivers)
      invoke.push(`        check("${id}Guard",orders.Checkout::${id},new Guard());`)
    const body=`import inventory.*;
import ledger.Data;
class Check {
    interface Attempt { boolean run(String key,int qty,Worker worker) throws Throwable; }
    static void check(String id,Attempt attempt,Worker worker) throws Throwable {
        Data.Stock.clear();
        Data.Stock.put("tea",12);
        System.out.print(id);
        for(int qty:new int[]{3,-2}) {
            try {
                System.out.print(" "+attempt.run("tea",qty,worker));
            } catch(ReflectiveOperationException | IllegalArgumentException | ClassCastException |
                    java.lang.invoke.WrongMethodTypeException ex) {
                System.out.print(" "+ex.getClass().getSimpleName());
            }
            System.out.print(" "+Data.Stock.get("tea"));
        }
        System.out.println();
    }
    public static void main(String[] args) throws Throwable {
${invoke.join('\n')}
    }
}
`
    fs.writeFileSync(path.join(cwd,'Check.java'),body)
    const run=args=>execFileSync(process.env.INVARIA_JAVA||'java',args,{encoding:'utf8',cwd,timeout:60000,
      env:{PATH:process.env.PATH,LANG:'C.UTF-8',HOME:cwd}})
    run(['Compile.java','-proc:none','-encoding','UTF-8','-d','classes','-classpath','classes',
      '-sourcepath','src','Check.java',...Object.keys(input.sources)])
    const lines=run(['-ea','-cp','classes','Check']).trim().split(/\r?\n/)
    assert.equal(lines.length,invoke.length)
    const records={}
    for(const line of lines) {
      const [key,positive,one,negative,two,...extra]=line.split(' ')
      assert(!extra.length && !Object.hasOwn(records,key) && one && two,line)
      const stock=s=>s==='null'?null:Number(s)
      records[key]=[positive,stock(one),negative,stock(two)]
    }
    return {input,cases,actual:records}
  } finally {fs.rmSync(cwd,{recursive:true,force:true})}
}
