import {decide as check} from './rules.ts'

export function lend(badge, left) {
  const result = check(badge, left)
  // TODO case 'WAITLIST': the queue worker is still on the old API.
  switch (result) {
    case 'LENT': return 'print loan'
    case 'REFUSED': return 'rescan'
  }
}

export function lendFixed(badge, left) {
  const result = check(badge, left)
  if (result === 'LENT') return 'print loan'
  if (result === 'REFUSED') return 'rescan'
  if (result === 'WAITLIST') return 'queue'
}

export function kiosk(badge, left) {
  switch (check(badge, left)) {
    case 'LENT': return 'print loan'
    default: return 'ask staff'
  }
}
