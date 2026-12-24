import { generateKeyPairSync } from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'
import { catalog, execute } from '../src/commands.mjs'
import { fixture, run } from './helpers.mjs'

export function workspace(t,files={}) {
  const {root,git,put} = fixture(t,files)
  const state = fixture(t).root, trust = fixture(t)
  const call = (name,args={})=>execute(catalog.find(t=>t.name===name),{state,...args},root)
  const policy = join(trust.root,'policy.json')
  function pin(raw) { trust.put('policy.json',JSON.stringify(raw)); fs.chmodSync(policy,0o600) }
  function issue(name,role,principals) {
    const {publicKey,privateKey} = generateKeyPairSync('ed25519')
    principals[name] = {role,publicKey:publicKey.export({format:'der',type:'spki'}).toString('base64')}
    const key=join(trust.root,name)
    fs.writeFileSync(key,privateKey.export({format:'pem',type:'pkcs8'}),{mode:0o600})
    return key
  }
  const invoke = (...args)=>run(['src/cli.mjs',...args,'--root',root,'--state',state])
  return {root,state,policy,call,pin,put,git,issue,invoke}
}
