import test from 'node:test'
import { cases } from '../eval/suites/watch-mcp-live.mjs'
for (const [id,run] of Object.entries(cases)) test(id,run)
