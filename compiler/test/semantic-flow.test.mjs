import test from 'node:test'
import {cases} from '../eval/suites/semantic-flow.mjs'

for (const [name,run] of Object.entries(cases)) test('Semantic flow / '+name,run)
