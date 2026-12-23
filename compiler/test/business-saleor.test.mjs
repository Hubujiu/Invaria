import assert from 'node:assert/strict'
import test from 'node:test'
import { bus } from '../commands/index.mjs'
import { validateSaleor } from './validate-business.mjs'

test('Saleor stock dispatch follows the reviewed manager, including partial ORM bindings',async()=>{
  const {archiveBytes,...report} = await validateSaleor(undefined,bus.dispatch)
  assert(archiveBytes>0 && archiveBytes<1024*1024)
  assert.deepEqual(report,{
    saleor:'b53cd6818e1bfa31037f27285a248bd89aa1dd06',files:3,rules:5,
    callsBefore:17,callsAfter:25,uncertainties:448,dispatchUncertainties:435,valueOperations:6,unresolvedResumes:7,
    resolved:8,partial:2,verdict:'review',
    unaffectedEditStale:0,managerEditStale:10,callsAfterManagerEdit:17,autoReactivated:0,withoutEvidence:'resolved'
  })
})
