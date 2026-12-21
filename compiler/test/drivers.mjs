import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
const drivers = {
  c: { ext:'c', entry:'main.c', content:[
    'int Checkout(int,int); int Available(int);',
    'int main(void) { return !(Available(0)==12 && Checkout(0,3) && !Checkout(0,0) && !Checkout(0,10) && Available(0)==9); }'
  ], compile:['cc','-std=c17','-pedantic-errors','-Wall','-o','run'], run:['./run'] },
  cpp: { ext:'cpp', entry:'main.cpp', content:[
    'bool Checkout(int,int); int Available(int);',
    'int main() { return !(Available(0)==12 && Checkout(0,3) && !Checkout(0,0) && !Checkout(0,10) && Available(0)==9); }'
  ], compile:['c++','-std=c++17','-pedantic-errors','-Wall','-o','run'], run:['./run'] },
  rust: { entry:'main.rs', content:[
    '#![allow(non_snake_case,non_upper_case_globals)]',
    'mod catalog; mod ledger; mod inventory; mod orders;',
    'fn main(){ use orders::Checkout; use catalog::Available;',
    ' assert_eq!(Available(0),12); assert!(Checkout(0,3)); assert!(!Checkout(0,0));',
    ' assert!(!Checkout(0,10)); assert_eq!(Available(0),9); }'
  ], compile:['rustc','--edition=2021','-o','run'], run:['./run'] },
  csharp:{ ext:'cs', entry:'Check.cs', content:[
    'using Shop; class Check { static int Main() {',
    ' return Catalog.Available(0)==12 && Orders.Checkout(0,3) && !Orders.Checkout(0,0) &&',
    ' !Orders.Checkout(0,10) && Catalog.Available(0)==9 ? 0 : 1; } }'
  ],compile:['mcs','-out:demo.exe'],run:['mono','demo.exe'] },
  kotlin:{ ext:'kt',entry:'Check.kt',content:[
    'import orders.Checkout','import catalog.Available','fun main() {',
    ' check(Available(0)==12 && Checkout(0,3) && !Checkout(0,0) && !Checkout(0,10) && Available(0)==9)','}'
  ],compile:['kotlinc','-d','build'],run:['kotlin','-classpath','build','CheckKt'] },
  scala:{ext:'scala',entry:'Check.scala',content:[
    'import shop._','object Check extends App {',
    ' require(Catalog.Available(0)==12 && Orders.Checkout(0,3) && !Orders.Checkout(0,0) && !Orders.Checkout(0,10) && Catalog.Available(0)==9)','}'
  ],compile:['scalac','-d','build'],run:['scala','-classpath','build','Check'] },
  swift:{ext:'swift',entry:'main.swift',content:[
    'precondition(Available(0)==12 && Checkout(0,3) && !Checkout(0,0) && !Checkout(0,10) && Available(0)==9)'
  ],compile:['swiftc','-swift-version','5','-o','run'],run:['./run'] },
  php:{ entry:'main.php',content:[
    '<?php','namespace Shop;', "require 'orders/Checkout.php';","require 'catalog/Catalog.php';",
    'exit(Available(0)===12 && Checkout(0,3) && !Checkout(0,0) && !Checkout(0,10) && Available(0)===9 ? 0 : 1);'
  ],run:['php','-n','main.php'] },
  ruby:{ entry:'main.rb',content:[
    "require_relative 'orders/checkout'","require_relative 'catalog/catalog'",
    'raise unless Catalog.Available(0)==12 && Orders.Checkout(0,3) && !Orders.Checkout(0,0) && !Orders.Checkout(0,10) && Catalog.Available(0)==9'
  ],run:['ruby','--disable-gems','main.rb'] },
  lua:{ entry:'main.lua',content:[
    'local order = require("orders.checkout")','local catalog = require("catalog.available")',
    'assert(catalog.Available("tea")==12 and order.Checkout("tea",3) and not order.Checkout("tea",0) and not order.Checkout("tea",10) and catalog.Available("tea")==9)'
  ],run:['lua','main.lua'] },
  dart:{ entry:'main.dart',content:[
    "import 'orders/checkout.dart';","import 'catalog/catalog.dart';",'void main() {',
    " if (Available(0)!=12 || !Checkout(0,3) || Checkout(0,0) || Checkout(0,10) || Available(0)!=9) throw 'inventory';",'}'
  ],run:['dart','main.dart'] }
}

const bypass = {
  c:'int Checkout(int,int); int Available(int); int main(void) {return !(Available(0)==12 && !Checkout(0,3) && Available(0)==0);}',
  cpp:'bool Checkout(int,int); int Available(int); int main() {return !(Available(0)==12 && !Checkout(0,3) && Available(0)==0);}',
  rust:'#![allow(non_snake_case,non_upper_case_globals)]\nmod catalog; mod ledger; mod inventory; mod orders; fn main() {assert_eq!(catalog::Available(0),12); assert!(!orders::Checkout(0,3)); assert_eq!(catalog::Available(0),0);}',
  csharp:'using Shop; class Check {static int Main() {return Catalog.Available(0)==12 && !Orders.Checkout(0,3) && Catalog.Available(0)==0 ? 0 : 1;}}',
  kotlin:'import orders.Checkout\nimport catalog.Available\nfun main(){check(Available(0)==12 && !Checkout(0,3) && Available(0)==0)}',
  scala:'import shop._\nobject Check extends App {require(Catalog.Available(0)==12 && !Orders.Checkout(0,3) && Catalog.Available(0)==0)}',
  swift:'precondition(Available(0)==12 && !Checkout(0,3) && Available(0)==0)',
  php:'<?php namespace Shop; require "orders/Checkout.php"; require "catalog/Catalog.php"; exit(Available(0)===12 && !Checkout(0,3) && Available(0)===0 ? 0 : 1);',
  ruby:'require_relative "orders/checkout"\nrequire_relative "catalog/catalog"\nraise unless Catalog.Available(0)==12 && !Orders.Checkout(0,3) && Catalog.Available(0)==0',
  lua:'local order=require("orders.checkout") local catalog=require("catalog.available") assert(catalog.Available("tea")==12 and not order.Checkout("tea",3) and catalog.Available("tea")==0)',
  dart:'import "orders/checkout.dart"; import "catalog/catalog.dart"; void main() {if(Available(0)!=12 || Checkout(0,3) || Available(0)!=0) throw "inventory";}'
}
export const languages = Object.keys(drivers)
export function runProgram(cwd,lang,content){
  const d=drivers[lang]
  const files = d.ext ? fs.readdirSync(cwd,{recursive:true}).filter(f=>f.endsWith('.'+d.ext)).sort() : []
  fs.mkdirSync(path.join(cwd,'build'))
  fs.writeFileSync(path.join(cwd,d.entry),content+'\n')
  const run=([bin,...args])=>execFileSync(bin,args,{cwd,timeout:120000,encoding:'utf8',env:{...process.env,DART_SUPPRESS_ANALYTICS:'true'}})
  if(d.compile) run([...d.compile,...files,d.entry])
  return run(d.run).trim()
}
export function runExample(cwd,lang,scenario){
  const content = scenario==='direct' ? bypass[lang] : drivers[lang].content.join('\n')
  assert.equal(runProgram(cwd,lang,content),'')
}

// Some JDK runtime images expose the compiler API without a javac launcher.
export const compilerDriver=`class Compile {
    public static void main(String[] args){
        System.exit(javax.tools.ToolProvider.getSystemJavaCompiler().run(null,null,null,args));
    }
}`
