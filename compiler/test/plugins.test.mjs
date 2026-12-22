import test from 'node:test'
import { collect } from '../eval/run.mjs'
const earlier = (await collect(1)).length
for (const {id,run} of (await collect(2)).slice(earlier)) test(id,run)
