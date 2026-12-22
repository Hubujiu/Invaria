import test from 'node:test'
import { cases } from '../eval/suites/ai-bindings.mjs'
for (const [id,run] of Object.entries(cases)) test('AI bindings / '+id,run)
