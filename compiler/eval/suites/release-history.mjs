import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fixture,repo } from '../../test/helpers.mjs'
import { bus } from '../../commands/index.mjs'
import { strictJSON } from '../../core/util.mjs'

const directory = path.join(repo,'docs/gate/evidence')
const openBoundaries = new Set(['focused-cpp','ownership-callback','dispatch','jdbc'])

// The 0.6 histories are immutable inputs, including deliberately relaxed
// policies. Always take the original declaration, never the proposal's.
function replay(name) {
  return fixture({},async root=>{
    const git = (...args)=>execFileSync('git',['-c','core.hooksPath=/dev/null',...args],
      {cwd:root,encoding:'utf8',stdio:'pipe'}).trim()
    git('clone','--quiet','--no-checkout','--',path.join(directory,name+'.bundle'),'.')
    const base = name==='ownership-callback' ? 'clean' : 'good'
    const run = (cmd,input)=>bus.dispatch(cmd,input,{root})
    await run('policy import',{policy:strictJSON(git('show',base+':invaria.json'))})
    const actual = {}
    const tags = git('tag','-l','--sort=refname').split('\n')
    assert(tags.includes(base) && tags.includes(base==='clean'?'private':'bad'))
    for (const head of tags) {
      const {verdict,review} = await run('pr',{base,head})
      const where = name+'@'+head
      const benign = ['clean','good','review','fixed','repair'].includes(head)
      // Some old examples depend on reflection, indirect calls or escaped
      // addresses. Under static-only analysis those still need a resolution.
      assert.equal(review.base.verdict,openBoundaries.has(name)?'blocked':'pass',where)
      assert.equal(review.head.verdict,benign ? review.base.verdict : 'blocked',where)
      const changed = git('diff','--name-only',base,head,'--','invaria.json','invaria.analysis.json')
      assert.equal(review.policy.requiresApproval,!!changed,where)
      assert.equal(verdict,changed && review.head.verdict==='pass' ? 'review':review.head.verdict,where)
      const violations = review.violationsAdded.map(v=>[v.variant,v.rule,v.file,v.line])
      const critical = review.uncertaintiesAdded.filter(u=>u.scope==='CRITICAL_PROTECTED')
      if (!benign) {
        if (head==='unknown' || name==='dispatch' || ['focused-knex','focused-reflect'].includes(name)) {
          assert(critical.length>0,where)
          if (name.startsWith('focused-')) {
            assert(critical.some(u=>u.kind==='unbound-client' && u.site.file==='src/catalog/tools.ts'),where)
            assert.deepEqual(violations,[],where)
          }
        } else if (name!=='focused-cpp') {
          const rule = head==='hidden' || name==='ownership-callback' ? 'PRIVATE_ENTRY':'OWNER_WRITE'
          assert(violations.some(v=>v[1]===rule),where)
          if (name==='mixed' || name==='warehouse') assert.equal(violations.length,name==='mixed'?4:13)
        }
      }
      if (review.policy.analysisChanged && ['drop','relaxed'].includes(head))
        assert(violations.some(v=>v[0]==='fast'),where)
      actual[head] = {verdict,violations,critical:critical.map(u=>[u.kind,u.site.file,u.site.line])}
    }
    assert(!fs.existsSync(path.join(root,'src')))
    return {actual}
  })
}

export const cases = Object.fromEntries(fs.readdirSync(directory).filter(f=>f.endsWith('.bundle')).sort().map(file=>{
  const name = file.slice(0,-7)
  return [name,()=>replay(name)]
}))
