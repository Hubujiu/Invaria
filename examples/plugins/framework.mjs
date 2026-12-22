export const manifest = {
  id:'fw-demo',kind:'framework',version:'1',languages:['lang-demo'],
  configSchema:{type:'object',properties:{name:{type:'string',minLength:1}},additionalProperties:false}
}
export const provideVirtualStubs = ()=>({test:'injected'})

export function lift({anchors,options}) {
  const a = anchors.find(node=>node.kind==='call-anchor' && node.expression==='send')
  if (!a) return {consumedAnchorIds:[]}
  const {file,line,column,end,from} = a
  const name = options.name ?? 'channel'
  return {
    consumedAnchorIds:[a.id],
    resources:[{file,line,column,end,id:file+'#resource',kind:'resource',name}],
    consumers:[{file,line,column,end,from,key:'message:'+name}]
  }
}
