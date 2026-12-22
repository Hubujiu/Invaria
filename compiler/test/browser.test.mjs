import test from 'node:test'
import { cases } from '../eval/suites/l3-auto-derive.mjs'
for (const [id,run] of Object.entries(cases)) test(id,run)
