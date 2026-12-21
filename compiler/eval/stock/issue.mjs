// Explicit maintenance operation for the reviewed *fixture*, never part of
// eval, CI, acceptance or release. No private key is persisted or sent to tests.
import { generateKeyPairSync } from 'node:crypto'
import { compile } from '../../model.mjs'
import { contractManifest } from '../../contracts.mjs'
import { signObservation } from '../../../integrations/verifier/sign.mjs'
import { sourcePatches, observeFixture, specimen } from './cases.mjs'
import { json } from '../../snapshot.mjs'

const scenarios=Object.keys(sourcePatches)
const observations=Object.fromEntries(scenarios.map(id=>[id,observeFixture(id)]))
const {publicKey,privateKey}=generateKeyPairSync('ed25519')
const authority=publicKey.export({type:'spki',format:'der'}).toString('base64')
const proofs={}
for(const id of scenarios) {
  const m=contractManifest(compile(specimen(id,authority)))
  const subject=m.contracts[0].verification.subject
  const receipt=signObservation(m,{contract:'retry',subject,results:observations[id].results},privateKey)
  Object.assign(proofs,receipt)
}
process.stdout.write(json({authority,observations,proofs}))
