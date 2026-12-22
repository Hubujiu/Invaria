const doc = JSON.parse(document.querySelector('#data').textContent)
const app = document.querySelector('#app')
const NS = 'http://www.w3.org/2000/svg'
function el(tag,cls,...children) {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  node.append(...children.flat().filter(c=>c!==null && c!==undefined && c!==false))
  return node
}
function svg(tag,attrs) {
  const node = document.createElementNS(NS,tag)
  for (const [key,value] of Object.entries(attrs)) node.setAttribute(key,value)
  return node
}
function icon(name,size=16) {
  const n = svg('svg',{class:'icon',width:size,height:size,'aria-hidden':'true'})
  n.append(svg('use',{href:'#i-'+name}))
  return n
}
function button(label,cls,fn,...children) {
  const node = el('button',cls,...children)
  node.type = 'button'
  node.title = label
  node.setAttribute('aria-label',label)
  node.addEventListener('click',fn)
  return node
}
function select(label,options,value,change) {
  const n = el('select','select')
  n.setAttribute('aria-label',label)
  for (const [key,name] of options) n.add(new Option(name,key,false,key===value))
  n.onchange = () => change(n.value)
  return n
}
const tag = (text,cls='') => el('span','tag '+cls,text)
const heading = (title,sub) => el('div','page-head',el('h1','',title),el('div','subtitle',sub))
const blank = label => el('div','empty',icon('circle-check',24),el('span','',label))
const mark = (node,name,value) => {node.dataset[name] = value; return node}

function brand() {
  return el('div','brand',el('span','logomark',el('i'),el('i'),el('i')),'Invaria')
}
