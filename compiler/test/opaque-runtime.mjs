// Compare static obligations with actual arguments emitted by trusted, local
// programs. Drivers are supplied only after analysis. Each captured statement
// is replayed on its own in-memory SQLite database, never a project database.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {execFileSync} from 'node:child_process'
import {DatabaseSync} from 'node:sqlite'
import {goExecutable} from '../adapters/native.mjs'
import {compile} from '../model.mjs'
import {hash,json} from '../snapshot.mjs'
import {fixture} from './boundary-cases.mjs'
import {runProgram,compilerDriver} from './drivers.mjs'
import {root} from './fixture.mjs'
import {injected,syntacticClients,extraClients} from './opaque-clients.mjs'

const clients={...injected,...syntacticClients,...extraClients}
const {input}=fixture('jdbc')
const model=compile({...input,sources:{...input.sources,...clients}})
const programs={
  c:['c',`#include <stdio.h>
void erase_c(void (*exec)(void*, const char*), void*);
void record(void *ctx,const char *query){puts(query);}
int main(void){erase_c(record,NULL);return 0;}`],
  cpp:['cpp',`#include <cstdio>
#include "adapter.inc"
struct Driver: Connector {void execute(const char *q) override {std::puts(q);}};
int main(){Driver db;erase_cpp(db);}`],
  rs:['rust',`include!("unbound.rs");
struct Driver;
impl Connector for Driver { fn execute_batch(&self,q:&str){println!("{}",q);} }
fn main(){erase_rust(&Driver);}`],
  kt:['kotlin','class Db { fun execSQL(sql:String) { println(sql) } }\nfun main() { clear(Db()) }'],
  swift:['swift','class Db { func execute(_ q:String) { print(q) } }\nclear(Db())'],
  scala:['scala','class Db { def execute(sql:String):Unit = println(sql) }\nobject Check extends App { Service.clear(new Db) }'],
  cs:['csharp',`public class Db { public void Execute(string q){System.Console.WriteLine(q);} }
class Check {static void Main(){Report.Test(new Db());}}`],
  rb:['ruby',`require_relative 'view'
class Client
  def execute(q); puts q; end
end
clear(Client.new)`],
  lua:['lua',`dofile("view.lua")
clear({exec=function(self,sql) print(sql) end})`],
  dart:['dart',`import "view.dart";
class Db { void execute(String sql) { print(sql); } }
void main() { clear(Db()); }`],
  php:['php',`<?php
require "view.php";
class DB {
  private $name;
  public static function table($name){ $db=new self(); $db->name=$name; return $db; }
  function update($values){
    if($values!==['quantity'=>0] || $this->name!=='warehouse_stock') throw new Exception('unexpected update');
    echo 'UPDATE '.$this->name.' SET quantity=0';
  }
}
reset_stock();`]
}

function observe(file,body,ext) {
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-client-'))
  const save=(f,text)=>{
    fs.mkdirSync(path.dirname(path.join(cwd,f)),{recursive:true})
    fs.writeFileSync(path.join(cwd,f),text)
  }
  const run=(cmd,args,extra={})=>execFileSync(cmd,args,{cwd,timeout:120000,
    env:{...process.env,...extra},encoding:'utf8'}).trim()
  try{
    const name=path.basename(file)
    // Include C++ in exactly one translation unit to share the virtual type.
    save(ext==='cpp'?'adapter.inc':ext==='go'?'catalog/'+name:name,body)
    if(programs[ext])return runProgram(cwd,...programs[ext])
    if(ext==='ts'||ext==='js'){
      save('package.json','{"type":"module"}')
      const entry=ext==='ts'?'discount':'erase'
      return run(process.execPath,['--input-type=module','-e',
        `import {${entry}} from './${name}'; ${entry}({raw:console.log})`])
    }
    if(ext==='py')return run(process.env.INVARIA_PYTHON||'python3',['-ISB','-c',`import types,sys
sys.path.insert(0,'.')
from gateway import clear_report
def table(name):
    assert name=='warehouse_stock'
    return types.SimpleNamespace(delete=lambda: print('DELETE FROM '+name))
clear_report(types.SimpleNamespace(table=table))`])
    if(ext==='java'){
      save('Main.java',`package catalog;
class Main {public static void main(String[] args){Unbound.erase(System.out::println);}}`)
      save('Compile.java',compilerDriver)
      const java=process.env.INVARIA_JAVA||'java'
      run(java,['Compile.java','-proc:none','-d','classes',name,'Main.java'])
      return run(java,['-cp','classes','catalog.Main'])
    }
    if(ext==='go'){
      save('go.mod','module example.org/opaque\n\ngo 1.23\n')
      save('catalog/run.go',`package catalog
import "fmt"
type Driver struct{}
func (Driver) Exec(q string){fmt.Println(q)}
func Run(){erase(Driver{})}`)
      save('main.go','package main\nimport "example.org/opaque/catalog"\nfunc main(){catalog.Run()}')
      return run(goExecutable(),['run','-buildvcs=false','.'],{GOTOOLCHAIN:'local',GOENV:'off',GOWORK:'off',
        GOPROXY:'off',GOSUMDB:'off',CGO_ENABLED:'0'})
    }
    assert.fail(file)
  }finally{fs.rmSync(cwd,{recursive:true,force:true})}
}

const rows=[]
for(const [file,body] of Object.entries(clients)){
  const ext=path.extname(file).slice(1)
  const problems=model.diagnostics.filter(d=>d.file===file)
  const hints=problems.filter(d=>d.proof?.kind==='framework')
  assert.equal(hints.length,1,file)
  assert.equal(hints[0].proof.origin.file,'src/ledger/models.py')
  assert(problems.every(d=>d.status==='unknown'))
  assert(!model.facts.accesses.some(a=>a.file===file))
  const sql=observe(file,body,ext)
  assert.match(sql,/warehouse_stock/)
  const db=new DatabaseSync(':memory:')
  try{
    db.exec("CREATE TABLE warehouse_stock(sku TEXT PRIMARY KEY, quantity INTEGER); INSERT INTO warehouse_stock VALUES ('tea',12)")
    db.exec(sql)
    const left=db.prepare("SELECT quantity FROM warehouse_stock WHERE sku='tea'").get()?.quantity??null
    assert.equal(left,ext==='ts'?9:ext==='php'?0:null,file)
    const {line,column,rule,proof}=hints[0]
    rows.push({file,sourceSHA256:hash(body),line,column,rule,proof,sql,initial:12,left})
    console.log('PASS',file+':'+line,sql,rule,'→',left)
  }finally{db.close()}
}
assert.equal(rows.length,16)
assert.equal(new Set(rows.map(r=>path.extname(r.file))).size,16)
const out=path.join(root,'output/boundary')
fs.mkdirSync(out,{recursive:true})
fs.writeFileSync(path.join(out,'client-replay.json'),json({mode:'argument capture and independent SQLite replay',
  sqlite:process.versions.sqlite,rows}))
console.log('PASS 16 languages, 16 observed arguments, 16 SQLite mutations, 16 review obligations')
