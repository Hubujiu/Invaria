import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const app = 'src/app/api.go'
const verify = (files,review)=>fixture(files,async(root,put)=>{
  const facts = async(changes={})=>{
    put(changes)
    await bus.dispatch('sync',{}, {root})
    const {facts} = await bus.dispatch('facts',{}, {root})
    assert.deepEqual(facts.parseErrors,[])
    return facts
  }
  return review(await facts(),facts)
})

test('Go package identity requires an unambiguous directory and never rebinds a bare standard import',()=>
  verify({
    [app]:`package app
import "os"
import "fmt"
import "queue"
import lib "events"
const Name = "x"
func Run() { os.ReadFile(Name); fmt.Println(Name); queue.Add(); lib.Add() }`,
    'src/vendor/other/os.go':'package os\nfunc ReadFile(s string) {}',
    'src/os/shadow.go':'package os\nfunc ReadFile(s string) {}',
    'src/fmt/print.go':'package fmt\nfunc Println(s string) {}',
    'src/other/queue.go':'package queue\nfunc Add() {}',
    'src/events/list.go':'package events\nfunc Add() {}'
  },async(facts,refresh)=>{
    const bound = a=>a.calls.filter(c=>c.file===app).map(c=>c.to)
    assert.deepEqual(bound(facts),['src/events/list.go#Add'])
    assert.deepEqual(facts.imports.map(i=>i.target),['src/events/list.go'])
    assert(facts.resources.some(r=>r.location?.via===app+'#Name'))
    const changed = await refresh({'src/sub/events/queue.go':'package events\nfunc Add() {}'})
    assert.deepEqual(bound(changed),[])
    assert.deepEqual(changed.imports,[])
    assert.deepEqual(bound(await refresh({'src/sub/events/queue.go':null})),bound(facts))
  }))

test('replacing a nested or promoted struct in a value copy severs the old map without affecting siblings',()=>
  verify({[app]:`package app
type State struct { rows map[int]int }
type Pair struct { first State; second State; State }
func(p Pair) Nested() {
  p.first.rows = make(map[int]int)
  p.first.rows[1] = 1
  p.second.rows[1] = 2
}
func(p Pair) Ancestor() {
  p.first = State{make(map[int]int)}
  p.first.rows[1] = 1
  p.second.rows[1] = 2
}
func(p Pair) Embedded() {
  p.State = State{make(map[int]int)}
  p.rows[1] = 1
}
func(p Pair) Maybe(flag bool) {
  if flag { p.first = State{make(map[int]int)} }
  p.first.rows[1] = 1
}
func(p *Pair) Shared() {
  p.first = State{make(map[int]int)}
  p.first.rows[1] = 1
}
`},facts=>{
    const updates = facts.accesses.filter(a=>a.kind==='write' && a.binding===app+'#State.rows')
    assert.deepEqual(updates.map(a=>[a.from,a.line]),[[app+'#Nested',7],[app+'#Ancestor',12],[app+'#Shared',24]])
    const candidates = facts.uncertainties.filter(u=>u.evidence.flow?.targets.includes(app+'#State.rows') &&
      u.subject.effectBound==='may-write')
    assert.deepEqual(candidates.map(u=>u.enclosing),[app+'#Maybe'])
  }))

test('only immutable direct aliases of package maps retain a static indexed update',()=>
  verify({
    'src/storage/data.go':'package storage\nvar Shared = map[string]int{}\nvar Fixed [3]int',
    [app]:`package app
import db "storage"
func Exact() { cache := db.Shared; cache["x"]++ }
func Copy() { local := db.Fixed; local[0]++ }
func Conditional(flag bool) {
  cache := db.Shared
  if flag { cache = map[string]int{} }
  cache["x"]++
}
func Capture() {
  cache := db.Shared
  reset := func(){ cache = map[string]int{} }
  reset()
  cache["x"]++
}
func Address() { cache := db.Shared; p := &cache; *p = map[string]int{}; cache["x"]++ }
`
  },facts=>{
    const dest = 'src/storage/data.go#Shared'
    assert.deepEqual(facts.accesses.filter(a=>a.kind==='write').map(a=>[a.from,a.binding]),[[app+'#Exact',dest]])
    const candidates = facts.uncertainties.filter(u=>u.evidence.flow?.targets.includes(dest) && u.subject.effectBound==='may-write')
    assert.deepEqual(candidates.map(u=>u.enclosing),['Conditional','Capture','Address'].map(f=>app+'#'+f))
  }))
