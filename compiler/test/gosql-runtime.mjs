// This oracle runs only the checked-in Go examples and the hash-pinned driver.
// The compiler never builds a module, invokes cgo or loads a database driver.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {root} from './fixture.mjs'
import {goExecutable} from '../adapters/native.mjs'
import {hash,json} from '../snapshot.mjs'
import {cases,file} from './gosql-cases.mjs'
import {compare} from './database-oracle.mjs'

export function verifyGoSQL({cwd,assets,run,save,dir,model}) {
  const lock=fs.readFileSync(path.join(root,'compiler/test/gosql.lock'),'utf8').trim()
  const [digest,relative]=lock.split(/\s+/)
  const archive=path.join(assets('gosql'),path.basename(relative))
  assert.equal(hash(fs.readFileSync(archive)),digest)
  const version=path.basename(relative,'.zip')
  run('unzip',['-q',archive,'-d','src'])
  const pkg=path.join(cwd,'src/github.com/mattn/go-sqlite3')
  fs.renameSync(pkg+'@'+version,pkg)
  // The upstream driver permits overriding its registration name. Register
  // the same driver with an update hook that survives transaction rollbacks.
  save('check.go',`package main
import (
  "catalog"
  "database/sql"
  "fmt"
  sqlite "github.com/mattn/go-sqlite3"
  "runtime"
  "strings"
)
const name="warehouse.db"
var events []string
func onUpdate(code int,db,table string,rowid int64) {
  if db!="main" || table!="warehouse_stock" {panic(table)}
  events=append(events,map[int]string{sqlite.SQLITE_INSERT:"INSERT",sqlite.SQLITE_DELETE:"DELETE",sqlite.SQLITE_UPDATE:"UPDATE"}[code])
}
func must(err error){if err!=nil {panic(err)}}
func main(){
  sql.Register("sqlite3",&sqlite.SQLiteDriver{ConnectHook:func(c *sqlite.SQLiteConn)error{
     c.RegisterUpdateHook(onUpdate); return nil
  }})
  version,_,_:=sqlite.Version()
  left,err:=catalog.Quantity("tea");must(err)
  fmt.Printf("%s\\t%s\\t%d\\n",runtime.Version(),version,left)
  db,err:=sql.Open("sqlite3",name);must(err);defer db.Close()
  for _,t:=range []struct{id string; probe func(string,string)}{
    ${cases.map(c=>`{"${c.id}",catalog.${c.id}},`).join('\n    ')}
  }{
    _,err=db.Exec("DELETE FROM warehouse_stock; INSERT INTO warehouse_stock VALUES ('tea',12)")
    must(err);events=nil
    t.probe("UPDATE warehouse_stock SET quantity=0 WHERE sku='tea'",name)
    value,err:=catalog.Quantity("tea")
    balance:=fmt.Sprint(value)
    if err==sql.ErrNoRows {balance="null"} else {must(err)}
    fmt.Printf("%s\\t%s\\t%s\\n",t.id,strings.Join(events,","),balance)
  }
}
`)
  run(goExecutable(),['build','-trimpath','-ldflags','-X github.com/mattn/go-sqlite3.driverName=baseline',
    '-o','verify','check.go'],{GOPATH:cwd,GO111MODULE:'off',GOPROXY:'off',GOTOOLCHAIN:'local',
    GOTELEMETRY:'off',GOENV:'off',GOWORK:'off',CGO_ENABLED:'1',CGO_CFLAGS:'-O0 -g0',GOFLAGS:''})
  const rows=run('./verify',[]).split('\n')
  const [go,sqlite,balance]=rows.shift().split('\t')
  assert.equal(balance,'9')
  const {summary,records}=compare(model,{cases,file},()=>{
    const [id,operation,left]=rows.shift().split('\t')
    return {id,operation,remaining:JSON.parse(left)}
  })
  assert.deepEqual(rows,[])
  fs.writeFileSync(path.join(dir,'gosql-runtime.json'),json({go,driver:version,sqlite,
    fromJDBC:Number(balance),summary,records}))
  console.log('PASS database/sql',version,'SQLite',sqlite,'receives Java balance',balance,json(summary).trim())
  return pkg
}
