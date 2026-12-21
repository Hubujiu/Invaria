import path from 'node:path'
import {root} from './fixture.mjs'
import {snapshot} from '../snapshot.mjs'

export const client='src/orders/checkout.py'
const collected=args=>`fn = api.Reserve
match command:
    case {"fn": fn}:
        return fn(sku, qty)
return False`.replace('api.Reserve',args)
const capture=(pattern,value='command')=>`name = "Reserve"
match ${value}:
    case ${pattern}:
        return getattr(api, name)(sku, qty)
return False`
const programs={
  direct:'return api.Reserve(sku, qty)',
  alias:'fn = api.Reserve\nreturn fn(sku, qty)',
  internal:'name = "Hold"\nreturn getattr(api, name)(sku, qty)',
  member:capture('{"api": name}'),
  sequence:capture('[name]', '[command["api"]]'),
  matchedValue:capture('str() as name','command["api"]'),
  mappingRest:capture('{**name}'),
  star:capture('[*name]', '[command["api"]]'),
  functionValue:collected('api.Reserve'),
  reflectedValue:collected('getattr(api, "Reserve")'),
  method:`op = "get"
match command:
    case {"op": op}:
        return getattr(Stock, op)(sku, 0)
return False`,
  exception:`name = "Reserve"
try:
    raise ValueError()
except ValueError as name:
    return getattr(api, name)(sku, qty)`,
  branch:`name = "Reserve"
if command["override"]:
    name = "Hold"
return getattr(api, name)(sku, qty)`,
  alternatives:'return getattr(api, "Hold" if command["override"] else "Reserve")(sku, qty)',
  wildcard:`name = "Reserve"
match command:
    case {"api": _}:
        return getattr(api, name)(sku, qty)
return False`,
  nestedCapture:`name = "Reserve"
def nested(incoming):
    match incoming:
        case {"api": name}:
            return name
return getattr(api, name)(sku, qty)`,
  nestedAssignment:`fn = api.Reserve
def nested():
    fn = "local"
    return fn
return fn(sku, qty)`,
  iteration:`name = "Reserve"
values = [name for name in ("Hold",)]
return getattr(api, name)(sku, qty)`,
  dictionaryRead:`op = "get"
match command:
    case {"op": _}:
        return getattr(Stock, op)(sku, 0)
return False`,
  dictionaryWrite:'return getattr(Stock, "pop")(sku, 0)'
}
export const cases=Object.keys(programs)
export function pythonFixture(id){
  const input=snapshot(path.join(root,'examples/polyglot/python'))
  input.sources[client]=`from ledger.data import Stock
import inventory.api as api

def Checkout(sku, qty, command):
    ${programs[id].replaceAll('\n','\n    ')}
`
  return input
}
