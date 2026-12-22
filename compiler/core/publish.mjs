import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { ensure } from './util.mjs'
import { settings } from './snapshot.mjs'

export function destination(root,name,allowedSetting) {
  ensure(typeof name === 'string' && name.length && !name.includes('\0'),'INVALID_OUTPUT','Expected output name')
  const requested = path.resolve(root,name)
  // Resolve the existing part of the destination before source-root checks.
  // Relative CLI paths can legitimately traverse symlinked project folders.
  let parent = path.dirname(requested)
  while (!fs.lstatSync(parent,{throwIfNoEntry:false})) parent = path.dirname(parent)
  const file = path.join(fs.realpathSync(parent),path.relative(parent,requested))
  ensure(![requested,file].some(p=>p.split(path.sep).some(s=>['.git','.invaria'].includes(s.toLowerCase()))),
    'INVALID_OUTPUT','Cannot write into version control or internal state')
  const relative = path.relative(root,file)
  ensure(relative === allowedSetting || !settings.includes(relative.split(path.sep)[0].toLowerCase()),
    'INVALID_OUTPUT','Cannot overwrite a different Invaria configuration')
  const existing = fs.lstatSync(file,{throwIfNoEntry:false})
  ensure(!existing || existing.isFile(),'INVALID_OUTPUT','Output path must be a regular file')
  return file
}

// Stage all bytes before publication. Recheck inputs after staging. When a
// destination was absent, an exclusive link prevents concurrent creation
// from being overwritten between verification and publication.
export function publish(files,{verify,exclusive=false}={}) {
  const staged = []
  try {
    for (const [dest,body] of files) {
      const dir = path.dirname(dest)
      fs.mkdirSync(dir,{recursive:true})
      const tmp = path.join(dir,'.invaria-'+randomUUID()+'.tmp')
      staged.push([tmp,dest])
      fs.writeFileSync(tmp,body,{flag:'wx',mode:0o600})
    }
    verify?.()
    for (const [tmp,dest] of staged) {
      if (!exclusive) fs.renameSync(tmp,dest)
      else try { fs.linkSync(tmp,dest) } catch (error) {
        ensure(error.code!=='EEXIST','SNAPSHOT_CHANGED','The output was created during publication')
        throw error
      }
    }
    return staged.map(([,dest])=>dest)
  } finally {
    for (const [tmp] of staged) if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
  }
}
