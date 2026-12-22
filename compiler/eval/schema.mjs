import fs from 'node:fs'
import { schemas } from '../core/schema.mjs'
import { json } from '../core/util.mjs'

fs.writeFileSync(new URL('../../docs/schema-v3.json', import.meta.url), json({ schema:3, definitions:schemas }))
