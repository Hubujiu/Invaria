// The entire example language is one instruction, "send".
export const manifest = {
  id:'lang-demo',kind:'language',version:'1',extensions:['.demo'],
  sample:{'src/event.demo':'send'}
}

export function parse({files,virtualStubs}) {
  const [file] = Object.keys(files)
  const site = {file,line:1,column:1,end:1}
  if (files[file].trimEnd()!=='send') return {
    symbols:[],anchors:[],parseErrors:[{site,code:'SYNTAX',message:'Expected send'}]
  }
  const symbol = {...site,id:file+'#start',name:'start',kind:'function',doc:virtualStubs.test ?? ''}
  return {
    symbols:[symbol],exports:{[symbol.id]:symbol.id},
    anchors:[{...site,kind:'call-anchor',from:symbol.id,id:file+'#send',boundary:{},expression:'send'}]
  }
}
