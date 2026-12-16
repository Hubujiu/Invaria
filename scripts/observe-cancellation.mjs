// Run in an isolated, pinned Orbit checkout. This independent observation never
// changes the suite's exit code. It records the balance after every action.
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
const { openStock }=await import(pathToFileURL(resolve('src/inventory/sqlite.mjs')));
const { createShop }=await import(pathToFileURL(resolve('src/shop.mjs')));
const rows=[];
for(const qty of [1,2,3]) {
  const stock=openStock(':memory:',{book:3});
  try {
    const shop=createShop(stock);
    const balances=[shop.available('book')];
    const order=await shop.submit({id:'one',sku:'book',qty});
    balances.push(shop.available('book'));
    const first=shop.cancel(order);
    balances.push(shop.available('book'));
    const second=shop.cancel(order);
    balances.push(shop.available('book'));
    rows.push({qty,balances,first,second,correct:first&&!second&&balances[1]===3-qty&&balances[2]===3&&balances[3]===3});
  } finally {stock.close();}
}
console.log(JSON.stringify({rows}));
