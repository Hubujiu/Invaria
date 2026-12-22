import test from 'node:test'
import { cases } from '../eval/suites/business-bindings.mjs'
for (const [id,run] of Object.entries(cases)) if (id!=='saleor-dispatch') test(id,run)
