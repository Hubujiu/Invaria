type Ticket = 'READY' | 'WAITING' | 'CLOSED'

function state(free: number): Ticket {
  if (free < 0) return 'CLOSED'
  return free === 0 ? 'WAITING' : 'READY'
}

export function submit(free: number) {
  const ticket = state(free)
  if (ticket === 'READY') return 'enter'
  if (ticket === 'CLOSED') return 'leave'
}

export function complete(free: number) {
  const ticket = state(free)
  if (ticket === 'READY') return 'enter'
  if (ticket === 'CLOSED') return 'leave'
  if (ticket === 'WAITING') return 'queue'
}
