// L2-only reproducible compilation parameters. No shell syntax, response
// files, absolute includes, arbitrary compiler flags or target plugins.
import { analysisFile, strictJSON } from './snapshot.mjs'
import { virtualPath } from './layout.mjs'

function check(value,field) {
  if(!value) throw Error(analysisFile+' — invalid '+field)
}
function record(x, allowed,field) {
  check(x && typeof x==='object' && !Array.isArray(x) && Object.keys(x).length<=64 &&
    (!allowed || Object.keys(x).every(k=>allowed.includes(k))),field)
}
function path(x, expand=false) {
  return typeof x==='string' && x.length<=256 && x.split('/').every(p=>/^[\w.-]+$/.test(p) &&
    !['.','..','.git'].includes(p) || (expand && p==='*')) && x.split('*').length<=2
}
function macros(defines,overlay=false) {
  record(defines,null,'macro table')
  for(const [k,v] of Object.entries(defines))
    check(/^_?[A-Za-z]\w{0,63}$/.test(k) && ((overlay && v===null) ||
      (Number.isSafeInteger(v) && Math.abs(v)<=2147483647)),'numeric macro')
}
function variantNames(value) {
  record(value,null,'variants')
  const ids=Object.keys(value).sort()
  check(ids.length>0 && ids.length<=7,'variant count')
  for(const id of ids)check(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(id) && id!=='default','variant name')
  return ids
}
function rustFlags(value,base) {
  if(value.target!==undefined)
    check(typeof value.target==='string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{1,95}$/.test(value.target)
      && value.target.includes('-') && !value.target.includes('..') && (!base || base.target!==undefined),'Rust target triple')
  if(value.test!==undefined)
    check(typeof value.test==='boolean' && (!base || base.test!==undefined),'Rust test mode')
  if(value.features!==undefined) {
    record(value.features,null,'Rust features')
    check(Object.keys(value.features).length,'Rust features')
    for(const [name,on] of Object.entries(value.features))
      check(/^[A-Za-z0-9_][\w.+-]{0,63}$/.test(name) && typeof on==='boolean' &&
        (!base||Object.hasOwn(base.features??{},name)),'Rust feature')
  }
}
export function analysisOptions(text, roots) {
  if (text===undefined) return {}
  const value=strictJSON(text,analysisFile)
  record(value,['clang','ecmascript','go','rust'],'adapter')
  if(value.rust!==undefined) {
    const r=value.rust
    record(r,['edition','features','test','target','variants'],'Rust options')
    if(r.edition!==undefined)check(['2021','2024'].includes(r.edition),'Rust edition')
    rustFlags(r)
    if(r.variants!==undefined)for(const id of variantNames(r.variants)) {
      const flags=r.variants[id]
      record(flags,['features','test','target'],'Rust variant')
      check(Object.keys(flags).length,'empty Rust variant')
      rustFlags(flags,r)
    }
  }
  if(value.clang!==undefined) {
    const c=value.clang
    record(c,['defines','include','c','cpp','variants'],'clang options')
    if(c.defines!==undefined)macros(c.defines)
    if(c.variants!==undefined) {
      const ids=variantNames(c.variants)
      if(value.rust?.variants)
        check(ids.join(',')===variantNames(value.rust.variants).join(','),'variant names must agree across adapters')
      for(const id of ids) {
        macros(c.variants[id],true)
        check(Object.keys(c.variants[id]).length>0,'empty variant')
      }
    }
    if(c.include!==undefined) {
      check(Array.isArray(c.include) && c.include.length<=24 && c.include.every(p=>path(p) && (roots || p.startsWith('src/'))),'include')
      c.include=c.include.map(p=>virtualPath(p,roots))
    }
    if (c.c!==undefined) check(['c11','c17','c23'].includes(c.c),'C standard')
    if (c.cpp!==undefined) check(['c++14','c++17','c++20','c++23'].includes(c.cpp),'C++ standard')
  }
  if(value.go!==undefined){
    record(value.go,['module'],'Go options')
    check(path(value.go.module),'Go module')
  }
  if(value.ecmascript!==undefined) {
    record(value.ecmascript,['paths'],'ECMAScript options')
    record(value.ecmascript.paths,null,'ECMAScript paths')
    for(const [from,to] of Object.entries(value.ecmascript.paths)) {
      check(path(from.replace(/^@/,''),true) && Array.isArray(to) && to.length>0 && to.length<=8 &&
        to.every(p=>path(p,true) && (roots || p.startsWith('src/')) && (!p.includes('*') || from.includes('*'))),'ECMAScript path mapping')
      value.ecmascript.paths[from]=to.map(p=>virtualPath(p,roots))
    }
  }
  return value
}

// Variants are independent configurations, never a union of preprocessor
// branches. The default build is mandatory and cannot be overridden by name.
export function builds(options) {
  const variants=options.clang?.variants??options.rust?.variants
  if(!variants)return [{options}]
  // A name denotes one actual build, not a Cartesian product. An adapter
  // without overlays has the same configuration in every build.
  return ['default',...Object.keys(variants).sort()].map(id=>{
    const current={...options}
    if(options.clang?.variants) {
      const {variants,...base}=options.clang
      current.clang=base
      if(id!=='default') {
        const defines={...base.defines,...variants[id]}
        for(const key of Object.keys(defines))if(defines[key]===null)delete defines[key]
        macros(defines)
        current.clang={...base,defines}
      }
    }
    if(options.rust?.variants) {
      const {variants,...base}=options.rust
      const extra=variants[id]
      current.rust=extra?{...base,...extra,
        ...(extra.features?{features:{...base.features,...extra.features}}:{})}:base
    }
    return {id,options:current}
  })
}
