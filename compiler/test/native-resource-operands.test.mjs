import assert from 'node:assert/strict'
import test from 'node:test'
import { native } from '../plugins/builtin/languages/native.mjs'

function parse(language, code) {
  const file = 'src/Archive.'+(language==='csharp' ? 'cs' : language)
  const plugin = native.find(p=>p.manifest.id==='lang-'+language)
  const ir = plugin.parse({files:{[file]:code},options:{}}).byFile[file]
  assert.deepEqual(ir.parseErrors,[])
  const flow = ir.syntax.flow ?? []
  const operations = flow.filter(r=>r.operation?.operand)
  for (const {value,operation} of operations) {
    assert.equal(operation.certainty,'open')
    assert.equal(operation.argumentSite.file,file)
    if (value.pathRelation) assert.equal(value.resourceKind,'directory')
  }
  const rows = method=>operations.filter(r=>r.operation.method===method)
  const scopes = method=>rows(method).map(({value,operation:{operand:o}})=>
    [o.object,o.action,value.pathRelation ?? 'self',...(o.role ? [o.role] : [])])
  const roles = method=>rows(method).sort((a,b)=>a.operation.argumentSite.column-b.operation.argumentSite.column)
    .map(({operation:o})=>[o.kind,o.operand.role])
  return {flow,rows,scopes,roles,operations}
}

test('C# keeps the observed file, directory action and lexical projection independent',()=>{
  const {scopes,roles,rows,operations} = parse('csharp',`using System.IO;
class Archive {
 static string root = "box", backup = "copy", target = "final";
 public static void Run(string input, string leaf) {
  Directory.CreateDirectory(root);
  Directory.CreateDirectory(Path.Combine(root,"sub"));
  Directory.GetFiles(root);
  Directory.GetFiles(Path.Combine(root,"sub"),"*",SearchOption.AllDirectories);
  Directory.Delete(root);
  Directory.Delete(Path.GetDirectoryName(root),true);
  File.WriteAllText(Path.Combine(path2:"file",path1:input),"x");
  File.WriteAllText(Path.Combine(root,leaf),"x");
  File.WriteAllText(Path.Combine(root,"../sibling"),"x");
  File.WriteAllText(Path.Combine(root,"/reset"),"x");
  File.WriteAllText(Path.Join(root,"/suffix"),"x");
  File.WriteAllText(Path.Combine(root,"sub","..","name"),"x");
  Directory.Move(destDirName:target,sourceDirName:root);
  File.Move(root,target);
  File.Replace(destinationBackupFileName:backup,destinationFileName:target,sourceFileName:root);
  File.Copy(destFileName:target,sourceFileName:root);
 }
}`)
  assert.deepEqual(scopes('System.IO.Directory.CreateDirectory'),[
    ['directory','ancestors','self'],['directory','ancestors','child']])
  assert.deepEqual(scopes('System.IO.Directory.GetFiles'),[
    ['directory','entries','self'],['directory','subtree','child']])
  assert.deepEqual(scopes('System.IO.Directory.Delete'),[
    ['directory','node','self'],['directory','subtree','parent']])
  assert.deepEqual(scopes('System.IO.File.WriteAllText'),
    ['child','derived','outside','reset','derived','derived'].map(r=>['file','contents',r]))
  assert.equal(rows('System.IO.File.WriteAllText')[0].value.index,0)
  assert.deepEqual(roles('System.IO.Directory.Move'),[['write','destination'],['write','source']])
  assert.deepEqual(roles('System.IO.File.Move'),[['write','source'],['write','destination']])
  assert(!operations.some(r=>r.operation.transfersEntry))
  assert.deepEqual(roles('System.IO.File.Replace'),[['write','backup'],['write','destination'],['write','source']])
  assert.deepEqual(roles('System.IO.File.Copy'),[['write','destination'],['read','source']])
})

test('C# runtime recursion options leave the directory action unknown',()=>{
  const {scopes} = parse('csharp',`using System.IO;
using Mode = System.IO.SearchOption;
class Archive {
 static string root="box";
 static void Run(bool recursive, Mode mode, EnumerationOptions settings) {
  Directory.Delete(recursive:recursive,path:root);
  Directory.Delete(recursive:(false),path:root);
  Directory.Delete(root,(true));
  Directory.EnumerateFiles(root,"*",mode);
  Directory.EnumerateFiles(root,"*",settings);
  Directory.EnumerateFiles(searchOption:Mode.TopDirectoryOnly,path:root,searchPattern:"*");
  Directory.EnumerateFiles(root,"*",Mode.AllDirectories);
 }
}`)
  assert.deepEqual(scopes('System.IO.Directory.Delete'),
    ['unknown','node','subtree'].map(action=>['directory',action,'self']))
  assert.deepEqual(scopes('System.IO.Directory.EnumerateFiles'),
    ['unknown','unknown','entries','subtree'].map(action=>['directory',action,'self']))
})

test('Go distinguishes generated children, virtual roots and the two ends of a transfer',()=>{
  const {scopes,roles,flow,operations} = parse('go',`package routes
import "os"
import "io"
import "io/fs"
import p "path/filepath"
var root="box"
func child(base string) string{return p.Join(base,"item")}
func output(base string) (*os.File,error){return os.Create(p.Join(base,"log"))}
func Run(leaf string, a,b *os.File){
 os.Mkdir(root,0700)
 os.MkdirAll(p.Join(root,"sub"),0700)
 os.MkdirTemp(root,"part")
 os.ReadDir(p.Dir(root))
 os.Rename(p.Join(root,"tmp"),p.Join(root,leaf))
 os.RemoveAll(root)
 os.WriteFile(p.Join(root,"../sibling"),nil,0600)
 os.WriteFile(p.Join(root,"/suffix"),nil,0600)
 os.WriteFile(p.Join(root,"sub","..","..","item"),nil,0600)
 os.WriteFile(p.Join(root,"\\x2e\\x2e/item"),nil,0600)
 os.WriteFile(p.Join(p.Dir(root),"item"),nil,0600)
 os.WriteFile(child(root),nil,0600)
 f,_:=os.CreateTemp(root,"part")
 f.WriteString("x")
 g,_:=output(root)
 g.WriteString("y")
 io.Copy(a,b)
 a.ReadFrom(b)
 fs.ReadDir(os.DirFS(root),".")
 fs.ReadFile(os.DirFS(root),"item")
 p.WalkDir(root,func(path string,entry fs.DirEntry,err error)error{return os.Remove(path)})
}`)
  assert.deepEqual(scopes('os.Mkdir'),[['directory','node','self']])
  assert.deepEqual(scopes('os.MkdirAll'),[['directory','ancestors','child']])
  assert.deepEqual(scopes('os.MkdirTemp'),[['directory','node','child']])
  assert.deepEqual(scopes('os.ReadDir'),[['directory','entries','parent']])
  assert.deepEqual(scopes('os.Rename'),[['path','node','child','source'],['path','node','derived','destination']])
  assert.deepEqual(operations.filter(r=>r.operation.transfersEntry).map(r=>r.operation.method),
    ['os.Rename','os.Rename'])
  assert.deepEqual(scopes('os.RemoveAll'),[['path','subtree','self']])
  // A leading slash does not reset the prefix in filepath.Join.
  assert.deepEqual(scopes('os.WriteFile').slice(0,5),
    ['outside','derived','outside','outside','derived'].map(r=>['file','contents',r]))
  const result = flow.find(r=>r.kind==='result' && r.from.endsWith('#child'))
  assert.equal(result.value.pathRelation,'child')
  assert.deepEqual(scopes('os.CreateTemp'),[['file','node','child']])
  assert.deepEqual(scopes('os.File.WriteString'),[['file','contents','child'],['file','contents','child']])
  for (const method of ['io.Copy','os.File.ReadFrom'])
    assert.deepEqual(roles(method),[['write','destination'],['read','source']])
  assert.deepEqual(scopes('io/fs.ReadDir'),[['directory','entries','self']])
  assert.deepEqual(scopes('io/fs.ReadFile'),[['file','contents','child']])
  assert.deepEqual(scopes('path/filepath.WalkDir'),[['path','subtree','self']])
  // The visitor can receive the starting path and any of its descendants.
  const visitor = flow.find(r=>r.kind==='argument' && r.to?.includes('<lambda>') && r.index===0)
  assert.equal(visitor.value.pathRelation,'derived')
})

test('A missing endpoint cannot pair up with the next move at the same line',()=>{
  const {rows} = parse('go',`package routes
import "os"
func Run(path string){os.Rename(path,os.Getenv("TO"));os.Rename(path,"new")}`)
  assert.deepEqual(rows('os.Rename').map(({operation:o})=>[o.operand.role,o.transfersEntry]),
    [['source',undefined],['source',true],['destination',true]])
})

test('Java keeps NIO factories, File handles and directory listings attached to their operand',()=>{
  const {scopes,roles,operations} = parse('java',`import java.nio.file.*;
import java.io.*;
class Archive {
 static final Path root=Path.of("box");
 static File base=new File("folder");
 static Path child(Path path){return path.resolve("child");}
 static Path reset(Path path){return path.resolve("/replace");}
 static void Run(String leaf,File other) throws Exception {
  Files.createDirectory(root);
  Files.createDirectories(child(root));
  Files.list(root.getParent());
  Files.walk(root);
  Files.move(root.resolve("tmp"),root.resolve(leaf));
  Files.copy(root,root.resolve("copy"));
  Files.writeString(root.resolve("../escape"),"x");
  Files.writeString(reset(root),"x");
  Files.writeString(root.resolve("child").resolve("file"),"x");
  new File(base,"nested").mkdirs();
  base.getParentFile().list();
  base.renameTo(other);
  new FileInputStream(new File(base,"from")).transferTo(new FileOutputStream(other));
 }
}`)
  const nio = 'java.nio.file.Files.'
  assert.deepEqual(scopes(nio+'createDirectory'),[['directory','node','self']])
  assert.deepEqual(scopes(nio+'createDirectories'),[['directory','ancestors','child']])
  assert.deepEqual(scopes(nio+'list'),[['directory','entries','parent']])
  assert.deepEqual(scopes(nio+'walk'),[['path','subtree','self']])
  assert.deepEqual(scopes(nio+'move'),[['path','node','child','source'],['path','node','derived','destination']])
  assert.deepEqual(roles(nio+'copy'),[['read','source'],['write','destination']])
  assert.deepEqual(operations.filter(r=>r.operation.transfersEntry).map(r=>r.operation.method),
    [nio+'move',nio+'move','java.io.File.renameTo','java.io.File.renameTo'])
  assert.deepEqual(scopes(nio+'writeString'),['outside','reset','child'].map(r=>['file','contents',r]))
  assert.deepEqual(scopes('java.io.File.mkdirs'),[['directory','ancestors','child']])
  assert.deepEqual(scopes('java.io.File.list'),[['directory','entries','parent']])
  assert.deepEqual(roles('java.io.File.renameTo'),[['write','source'],['write','destination']])
  assert.deepEqual(scopes('java.io.FileInputStream.transferTo'),[
    ['file','contents','child','source'],['file','contents','self','destination']])
})

test('Same-named project methods cannot supply resource roles or path relations',()=>{
  for (const [language,code] of Object.entries({
    csharp:`using System.IO;
class Other { public string Combine(string a,string b)=>a; public void Move(string a,string b){} }
class Archive { static void Run(Other Path, Other File, string root) {
 File.Move(root,Path.Combine(root,"item"));
} }`,
    java:`import java.nio.file.Path;
class Other { void move(Path a,Path b){} }
class Archive { static void Run(Other Files,Path root){Files.move(root,root);} }`,
    go:`package archive
import os "example.org/project/os"
func Run(root string){os.Rename(root,root)}`
  })) {
    const {operations,flow} = parse(language,code)
    assert.deepEqual(operations,[],language)
    assert(!flow.some(r=>r.value.pathRelation),language)
  }
})
