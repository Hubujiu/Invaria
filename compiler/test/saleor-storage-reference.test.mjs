import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { hash, strictJSON } from '../core/util.mjs'
import { saleorReference } from './saleor-reference.mjs'

const read = name=>fs.readFileSync(new URL('../../docs/gate/evidence/saleor-'+name+'.json',import.meta.url),'utf8')
const raw = read('storage-reference')
const proof = strictJSON(raw)
const {inventory:{storage}} = strictJSON(read('resources'))

test('Each original external write has a pinned independent file-storage route, without approval',()=>{
  assert.equal(hash(raw),'c9e23dc89d1963d260e6806cdcaf45234c35178e05db2f9cbf0575915f50a58d')
  assert.equal(proof.saleor,saleorReference.saleor)
  assert.equal(proof.mode,'static-possible-routes')
  assert.equal(proof.approved,false)
  assert.equal(proof.deployedBackend,null)
  assert.equal(proof.wheels['django-5.2.20-py3-none-any.whl'],saleorReference.django.wheelSha256)
  assert.equal(proof.wheels['django_storages-1.14.6-py3-none-any.whl'],
    '11b7b6200e1cb5ffcd9962bd3673a39c7d6a6109e8096f0e03d46fab3d3aabd9')
  const external = saleorReference.sites.filter(s=>s.externalWrites.includes('private-storage'))
  assert.equal(external.length,5)
  assert.deepEqual(proof.sites,external.map(({id,method,site:{file,line,end}})=>({
    id,method,site:file+':'+line+(end===line?'':'-'+end)
  })))
  assert.deepEqual(proof.sites.map(s=>s.id),storage.sites)
  const {model,field,resource,managers} = proof.payload
  assert.deepEqual(storage.fields,[{model,name:field,storage:resource}])
  assert.deepEqual(new Set(proof.sites.map(r=>r.method)),new Set(Object.keys(managers)))
})

test('The four backend possibilities agree with L2 and preserve first-true precedence and fallback',()=>{
  const routes = proof.firstTruthyOrFallback
  const [{storageConfig:config}] = storage.stores
  assert.equal(proof.payload.setting,config.key)
  assert.deepEqual(routes.map(r=>[r.whenTruthy,r.operation]),[
    ['AWS_MEDIA_PRIVATE_BUCKET_NAME','obj.upload_fileobj'],
    ['GS_MEDIA_PRIVATE_BUCKET_NAME','file_object.blob.upload_from_file'],
    ['AZURE_CONTAINER_PRIVATE','self.client.upload_blob'],
    [null,'_file.write']
  ])
  const [fallback,...overrides] = config.assignments
  assert.deepEqual(routes.map(r=>[r.path,r.setting]),[...overrides,fallback].map(r=>[r.path,r.file+':'+r.line]))
  assert.equal(routes[0].alias,'storages/backends/s3boto3.py:6')
  assert.equal(proof.dispatch['FieldFile.save'],'django/db/models/fields/files.py:99')
  assert.equal(proof.dispatch.ifSaveInstance,'django/db/models/fields/files.py:104-105')
})
