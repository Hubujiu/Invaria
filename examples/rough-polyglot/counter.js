const state = free => {
  if (free < 0) return 'CLOSED'
  if (free === 0) return 'WAITING'
  return 'READY'
}

export function submit(free) {
  const ticket = state(free)
  // TODO case 'WAITING': return 'queue'
  switch (ticket) {
    case 'READY': return 'enter'
    case 'CLOSED': return 'leave'
  }
}

export function complete(free) {
  switch (state(free)) {
    case 'READY': return 'enter'
    case 'CLOSED': return 'leave'
    default: return 'queue'
  }
}
