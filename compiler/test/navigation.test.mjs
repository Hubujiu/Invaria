import test from 'node:test'
import { cases } from '../eval/suites/navigation-budget.mjs'
for (const [id,run] of Object.entries(cases)) test(id,run)
