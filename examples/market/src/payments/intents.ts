const intents = new Map<string, number>()

export function open(id: string, amount: number) {
  if (!Number.isSafeInteger(amount) || amount <= 0) throw Error('Invalid amount')
  if (intents.has(id) && intents.get(id) !== amount) throw Error('Price mismatch')
  intents.set(id, amount)
}

export function discard(id: string) {
  return intents.delete(id)
}
