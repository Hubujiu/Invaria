// Shared by the local worker and the offline HTML. A recipe is pure data.
// The expected behavior lives here, separately from the candidate's code.
export const regressionLabels=Object.freeze({
  submit:'提交订单',cancel:'取消并重复取消',retry:'用同一订单号重试',race:'两个订单同时预占'
});
export const regressionFormat='orbit-regressions-v1';
export const recipeKey=({scenario,stock,qty})=>[scenario,stock,qty].join('-');
export function normalizeRecipes(input){
  if(!Array.isArray(input)||input.length>40)throw new Error('每组最多保存 40 条回归条件。');
  const seen=new Set();
  return input.map(v=>{
    const {scenario,stock,qty}=v||{};
    if(typeof scenario!=='string'||!Object.hasOwn(regressionLabels,scenario)||
      !Number.isSafeInteger(stock)||stock<0||stock>999||!Number.isSafeInteger(qty)||qty<1||qty>999)
      throw new Error('请选择可用的场景，初始库存为 0 至 999 件，购买数量为 1 至 999 件。');
    if(scenario==='cancel'&&stock<qty)throw new Error('取消场景需要先成功下单，请增加初始库存或减少购买数量。');
    const value={scenario,stock,qty},id=recipeKey(value);
    if(seen.has(id))throw new Error('已保存相同条件。');
    seen.add(id);return value;
  });
}
export function readRecipeFile(data){
  if(data?.format!==regressionFormat||data.repository!=='orbit-shop'||!data.cases?.length)
    throw new Error('请选择 orbit-shop 导出的回归条件文件。');
  return normalizeRecipes(data.cases);
}
export function regressionFile(cases){
  return {format:regressionFormat,repository:'orbit-shop',cases:normalizeRecipes(cases)};
}
function expectedOrder(accepted){
  return accepted?'pending / ready':'out_of_stock / blocked';
}
export function recipeOracle({scenario,stock,qty}){
  const enough=stock>=qty,afterOrder=enough?stock-qty:stock;
  const first=expectedOrder(enough);
  const balances=[stock,afterOrder],outputs=[first];
  let held=stock-afterOrder;
  if(scenario==='cancel'){
    balances.push(stock,stock);outputs.push('released','ignored');held=0;
  }else if(scenario==='retry'){
    balances.push(afterOrder);outputs.push(first);
  }else if(scenario==='race'){
    // Both clients read the initial balance. A is released before B.
    const second=afterOrder>=qty;
    balances.push(second?afterOrder-qty:afterOrder);
    outputs.push(expectedOrder(second));held=stock-balances.at(-1);
  }
  return {balances,outputs,held};
}
export function sameObservation(a,b){
  return !!a&&!!b&&['balances','outputs'].every(k=>Array.isArray(a[k])&&Array.isArray(b[k])&&a[k].length===b[k].length&&
    a[k].every((v,i)=>v===b[k][i]))&&a.held===b.held;
}
async function runRecipe(recipe,create,open){
  const {scenario,stock,qty}=recipe;
  const db=open({book:stock});
  try{
    const shop=create(db),balances=[shop.available('book')],outputs=[];
    const request={id:'A',sku:'book',qty};
    const record=order=>{outputs.push(order.status+' / '+order.payment);balances.push(shop.available('book'));};
    if(scenario==='race'){
      const reads=[];
      // Resolve A's commit first, independent of JS event loop timing.
      const start=(store,id)=>{
        let resume;
        const pause=new Promise(resolve=>{resume=resolve;});
        const pending=store.submit({...request,id},observed=>{reads.push(observed);return pause;});
        return async()=>{resume();record(await pending);};
      };
      const one=start(shop,'A'),two=start(create(db),'B');
      try{await one();}finally{await two();}
      if(reads.length!==2||reads.some(n=>n!==stock))throw new Error('并发读取点不一致，无法按指定顺序复现。');
    }else{
      const order=await shop.submit(request);record(order);
      if(scenario==='cancel'){
        for(let i=0;i<2;i++){
          const cancelled=await shop.cancel(order);
          outputs.push(cancelled===true?'released':cancelled===false?'ignored':'unknown');
          balances.push(shop.available('book'));
        }
      }
      if(scenario==='retry')record(await shop.submit({...request}));
    }
    const held=db.receipts().filter(r=>r.state==='reserved').reduce((n,r)=>n+r.qty,0);
    return {balances,outputs,held};
  }finally{db.close?.();}
}
export async function executeRecipes(cases,create,open){
  const rows=[];
  for(const recipe of normalizeRecipes(cases)){
    const expected=recipeOracle(recipe),actual=await runRecipe(recipe,create,open);
    rows.push({key:recipeKey(recipe),expected,actual,ok:sameObservation(expected,actual)});
  }
  if(!rows.length)throw new Error('请至少保存一条回归条件。');
  return {rows,ok:rows.every(r=>r.ok)};
}
// Re-evaluate the expected side. No imported "pass" marker carries authority.
export function validRecipeReport(report,version,cases,engineHash){
  if(!report||!version||report.commit!==version.commit||report.fingerprint!==version.fingerprint||
    report.engineHash!==engineHash||!Array.isArray(report.rows)||!cases.length||report.rows.length!==cases.length)return false;
  return report.rows.every((row,i)=>{
    const expected=recipeOracle(cases[i]);
    return row?.key===recipeKey(cases[i])&&sameObservation(row.expected,expected)&&row.actual&&
      Array.isArray(row.actual.balances)&&Array.isArray(row.actual.outputs)&&
      row.actual.balances.length===expected.balances.length&&row.actual.outputs.length===expected.outputs.length&&
      row.actual.balances.every(Number.isSafeInteger)&&Number.isSafeInteger(row.actual.held)&&
      row.actual.outputs.every(s=>typeof s==='string')&&row.ok===sameObservation(row.actual,expected);
  })&&report.ok===report.rows.every(r=>r.ok);
}
