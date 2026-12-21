// This file is copied only into the reviewed evaluation fixture.
import { reserve, release } from '../src/inventory/index.ts'
import { stock } from '../src/ledger/index.ts'

const balance=()=>stock.get('tea')
const quantities=[balance()]
const first=reserve('order-A','tea',3)
quantities.push(balance())
const retry=reserve('order-A','tea',3)
quantities.push(balance())
let conflict=false
try { reserve('order-A','tea',2) } catch(e) { conflict=e.message==='Conflicting request' }
const once=release('order-A')
const twice=release('order-A')
quantities.push(balance())
const state=ok=>ok?'pass':'fail'
console.log(JSON.stringify({quantities,results:{
  initial:state(first && quantities[0]===12 && quantities[1]===9),
  idempotent:state(retry && quantities[2]===9),
  mismatch:state(conflict),
  restore:state(once && !twice && quantities[3]===12)
}}))
