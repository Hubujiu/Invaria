import test from 'node:test'
import { collect } from '../eval/run.mjs'
for (const {id,run} of await collect(1)) test(id,run)
