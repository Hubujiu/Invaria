import { python } from '../python.mjs'
import { object,boolean,string,list,choice } from '../../../core/schema.mjs'

const settings = {
  clang:object({
    defines:{type:'object',propertyNames:{pattern:'^[A-Za-z_][A-Za-z0-9_]*$'},additionalProperties:{type:'integer'}},
    include:list(string),c:string,cpp:string
  }),
  rust:object({features:{type:'object',additionalProperties:boolean},edition:choice('2015','2018','2021','2024')})
}

function adapter(profile, languages, extensions, source, engine = 'Tree-sitter') {
  return {
    manifest:{
      id:'lang-' + profile, version:'3.0.0', kind:'language', languages, extensions, optionsKey:profile,
      sample:{['src/probe'+extensions[0]]:source},configSchema:settings[profile] ?? object(),
      granularity:'group', description:engine + ' · ' + languages.join(' / '),
      ...(profile === 'clang' && { variantKey:'defines' })
    },
    parse:params => python('native',params,profile)
  }
}
export const native = [
  adapter('clang',['C','C++'],['.c','.h','.cpp','.hpp','.cxx','.cc','.hxx','.hh'],'int probe(void){return 1;}','libclang'),
  adapter('rust',['Rust'],['.rs'],'pub fn probe() {}'),
  adapter('go',['Go'],['.go'],'package sample\nfunc Probe() {}'),
  adapter('java',['Java'],['.java'],'class Sample { static void probe(){} }'),
  adapter('csharp',['C#'],['.cs'],'class Sample { public static void Probe(){} }'),
  adapter('kotlin',['Kotlin'],['.kt'],'fun probe() {}'),
  adapter('scala',['Scala'],['.scala'],'object Sample { def probe(): Int = 1 }'),
  adapter('swift',['Swift'],['.swift'],'func probe() {}'),
  adapter('ruby',['Ruby'],['.rb'],'module Sample\n def self.probe()\n  1\n end\nend'),
  adapter('php',['PHP'],['.php'],'<?php class Sample { public static function probe() {} }'),
  adapter('lua',['Lua'],['.lua'],'local M = {}\nfunction M.probe() return 1 end\nreturn M'),
  adapter('dart',['Dart'],['.dart'],'int probe() { return 1; }')
]
