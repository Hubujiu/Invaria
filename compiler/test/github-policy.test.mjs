import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inspectPolicy } from '../../scripts/github/policy.mjs'

// Keep the two GitHub REST schemas distinct, including their different owner flags.
const options={context:'required',appId:15368}
const required={type:'required_status_checks',parameters:{
  strict_required_status_checks_policy:true,
  required_status_checks:[{context:'required',integration_id:15368}]
}}
const owners={type:'pull_request',parameters:{
  require_code_owner_review:true,dismiss_stale_reviews_on_push:true,required_approving_review_count:1
}}
const status={strict:true,contexts:['required'],checks:[{context:'required',app_id:15368}]}
const reviews={require_code_owner_reviews:true,dismiss_stale_reviews:true,required_approving_review_count:1}
const classic={required_status_checks:status,required_pull_request_reviews:reviews}
const rule=(base,fields)=>({...base,parameters:{...base.parameters,...fields}})
const team={type:'Team',reviewer:{id:18}}
const approval={type:'required_reviewers',prevent_self_review:true,reviewers:[{type:'User',reviewer:{id:42}}]}
const environment={name:'invaria-policy',protection_rules:[approval]}
const flag={name:'INVARIA_POLICY_REVIEW_ENABLED',value:'true'}
const base={branch:{protected:true},rules:[required,owners],classic:null,environment,flag}

function verify(changes,expected={},target=options){
  const {checks,status,exit}=inspectPolicy(structuredClone({...base,...changes}),{...target})
  const wanted={branchProtected:'observed',requiredCheck:'observed',ownerReview:'observed',
    policyReviewers:'observed',policyFlag:'observed',...expected}
  assert.equal(checks.length,Object.keys(wanted).length)
  assert.deepEqual(Object.fromEntries(checks.map(c=>[c.id,c.status])),wanted)
  const states=Object.values(wanted)
  const overall=states.includes('missing')?'missing':states.includes('unknown')?'unknown':'observed'
  assert.deepEqual([status,exit],[overall,{observed:0,missing:1,unknown:2}[overall]])
}

test('Either API can prove a check, even if the other is inaccessible',()=>{
  verify({})
  verify({classic:undefined})
  verify({rules:undefined,classic})
  verify({rules:[required],classic:{required_pull_request_reviews:reviews}})
  verify({rules:[owners],classic:{required_status_checks:status}})
})

test('An unprotected branch is a definite gap even without access to either protection API',()=>{
  const missing={branchProtected:'missing',requiredCheck:'missing',ownerReview:'missing'}
  verify({branch:{protected:false},rules:undefined,classic:undefined},missing)
  verify({branch:{protected:false},classic},missing)
})

test('A protected branch needs evidence from at least one readable source for each requirement',()=>{
  for(const absent of [null,undefined]){
    verify({branch:absent},{branchProtected:'unknown'})
    verify({rules:[owners],classic:absent},{requiredCheck:'unknown'})
    verify({rules:absent,classic:{required_status_checks:status}},{ownerReview:'unknown'})
    verify({rules:absent,classic:absent},{requiredCheck:'unknown',ownerReview:'unknown'})
  }
  verify({rules:[],classic:{}},{requiredCheck:'missing',ownerReview:'missing'})
})

test('A strict status check must bind the exact context and app in one entry',()=>{
  const weak=rule(required,{strict_required_status_checks_policy:false})
  const split=rule(required,{required_status_checks:[
    {context:'required',integration_id:99},{context:'Required',integration_id:15368}
  ]})
  verify({rules:[owners,weak,split],classic:{}},{requiredCheck:'missing'})
  verify({rules:[owners,weak,split,required],classic:{}})
  verify({classic},{requiredCheck:'missing'},{...options,appId:99})
  verify({classic},{requiredCheck:'missing'},{...options,context:'Invaria / required'})
  for(const fields of [{strict:false},{checks:[]},{checks:[{context:'required',app_id:null}]},
    {checks:[{context:'required',app_id:99},{context:'required ',app_id:15368}]}]){
    verify({rules:[owners],classic:{required_status_checks:{...status,...fields}}},{requiredCheck:'missing'})
  }
})

test('Legacy contexts alone cannot establish a trusted App binding',()=>{
  const legacy={required_status_checks:{strict:true,contexts:['required']}}
  verify({rules:[owners],classic:legacy},{requiredCheck:'unknown'})
  const unbound=rule(required,{required_status_checks:[{context:'required'}]})
  verify({rules:[owners,unbound],classic:{}},{requiredCheck:'missing'})
})

test('Owner, stale approval dismissal and review count must hold in one rule or classic block',()=>{
  const gaps=[
    [{require_code_owner_review:false},{require_code_owner_reviews:false}],
    [{dismiss_stale_reviews_on_push:false},{dismiss_stale_reviews:false}],
    [{required_approving_review_count:0},{required_approving_review_count:0}]
  ]
  for(const [active,old] of gaps)
    verify({rules:[required,rule(owners,active)],classic:{required_pull_request_reviews:{...reviews,...old}}},
      {ownerReview:'missing'})
  verify({rules:[required,...gaps.map(([fields])=>rule(owners,fields))],
    classic:{required_pull_request_reviews:{...reviews,dismiss_stale_reviews:false}}},{ownerReview:'missing'})
})

test('The named environment requires a user or team and self-review prevention together',()=>{
  const policy=(...rules)=>({environment:{...environment,protection_rules:rules}})
  verify(policy({...approval,reviewers:[team]}))
  verify({environment:{...environment,can_admins_bypass:true}}) // Bypass needs a separate manual review.
  verify({environment:{...environment,name:'other'}},{policyReviewers:'unknown'})
  for(const reviewers of [[],[{type:'Team',reviewer:{id:0}}],[{type:'App',reviewer:{id:18}}]])
    verify(policy({...approval,reviewers}),{policyReviewers:'missing'})
  verify(policy({...approval,reviewers:[]},{...approval,prevent_self_review:false}),{policyReviewers:'missing'})
})

test('Only the exact environment variable and the literal string true enable policy review',()=>{
  for(const value of ['false','TRUE','true '])
    verify({flag:{...flag,value}},{policyFlag:'missing'})
  verify({flag:{...flag,value:true}},{policyFlag:'unknown'})
  verify({flag:{...flag,name:'OTHER'}},{policyFlag:'unknown'})
})

test('Confirmed absence blocks, inaccessible environment data stays unknown, and missing wins',()=>{
  verify({environment:null,flag:null},{policyReviewers:'missing',policyFlag:'missing'})
  verify({environment:undefined,flag:undefined},{policyReviewers:'unknown',policyFlag:'unknown'})
  verify({environment:undefined,flag:null},{policyReviewers:'unknown',policyFlag:'missing'})
})
