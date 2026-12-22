import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const repo = fileURLToPath(new URL('../../',import.meta.url))
export function write(root, files) {
  for (const [name, value] of Object.entries(files)) {
    const dest = path.join(root,name)
    fs.mkdirSync(path.dirname(dest),{ recursive:true })
    if (value === null) fs.unlinkSync(dest)
    else fs.writeFileSync(dest,typeof value === 'string' ? value : JSON.stringify(value,null,2))
  }
}
export async function fixture(files,run,label='') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'invaria-'))
  const root = path.join(tmp,label)
  try {
    if (typeof files === 'string') fs.cpSync(path.join(repo,'examples',files),root,
      { recursive:true, filter:file => path.basename(file) !== '.invaria' })
    else write(root,files)
    return await run(root, changes => write(root,changes))
  } finally { fs.rmSync(tmp, { recursive:true, force:true }) }
}
