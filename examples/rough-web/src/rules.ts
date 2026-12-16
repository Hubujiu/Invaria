type Decision = 'REFUSED' | 'WAITLIST' | 'LENT'

// The old client still sends an empty id when the badge scanner jams.
export function decide(badge: string, left: number): Decision {
  if (!badge.trim()) return 'REFUSED'
  return left <= 0 ? 'WAITLIST' : 'LENT'
}
