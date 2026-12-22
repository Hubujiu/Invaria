import test from 'node:test'
import { cases } from '../eval/suites/reasoning.mjs'
for (const [id,run] of Object.entries(cases)) test(id,run)
