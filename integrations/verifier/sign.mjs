#!/usr/bin/env node
// For a separate, trusted signing job. Neither input may be controlled by
// the candidate. This process never loads the application or executes tests.
import { createPrivateKey, createPublicKey, sign } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { json, strictJSON } from '../../compiler/snapshot.mjs'
import { statement } from '../../compiler/contracts.mjs'

export function signObservation(manifest,observation,privateKey) {
  const {contract,subject,results}=observation
  const row=manifest.contracts?.find(c=>c.id===contract)
  const v=row?.verification
  if(!v || !/^[a-f0-9]{64}$/.test(subject) || subject!==v.subject || v.reason==='missing-test')
    throw Error('Missing verifier or unexpected subject')
  if(!results || typeof results!=='object' || Array.isArray(results) || !v.assertions.length ||
    Object.keys(results).length!==v.assertions.length ||
    !v.assertions.every(id=>Object.hasOwn(results,id) && ['pass','fail'].includes(results[id])))
    throw Error('Expected one explicit pass or fail for every declared assertion')
  const key=createPublicKey(privateKey)
  if(key.asymmetricKeyType!=='ed25519' ||
      key.export({type:'spki',format:'der'}).toString('base64')!==v.authority)
    throw Error('Signing key does not match the protected verifier authority')
  const values=v.assertions.map(id=>results[id])
  const signature=sign(null,statement(subject,values),privateKey).toString('base64')
  return {[subject]:{results:values,signature}}
}

if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {
    const args=process.argv.slice(2)
    if(args.length!==2)throw Error('Usage: sign.mjs manifest.json observed.json 3< key.pem')
    const [manifest,observed]=args.map(f=>strictJSON(fs.readFileSync(f,'utf8'),f))
    const key=createPrivateKey(fs.readFileSync(3))
    process.stdout.write(json(signObservation(manifest,observed,key)))
  } catch(e) {
    process.stderr.write('Verifier: '+e.message+'\n')
    process.exitCode=2
  }
}
