import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { executeRecipes } from '../lib/regression.mjs';

// The parent process chooses the working directory. No file paths or programs
// are accepted from a recipe. Each condition gets an independent SQLite DB.
const {openStock}=await import(pathToFileURL(resolve('src/inventory/sqlite.mjs')));
const {createShop}=await import(pathToFileURL(resolve('src/shop.mjs')));
const cases=JSON.parse(Buffer.from(process.argv[2],'base64url').toString('utf8'));
const report=await executeRecipes(cases,createShop,initial=>openStock(':memory:',initial));
console.log(JSON.stringify(report));
process.exitCode=report.ok?0:1;
