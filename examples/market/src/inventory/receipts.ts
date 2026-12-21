type Receipt = { sku: string, qty: number, state: 'held' | 'rejected' | 'released' }
const receipts = new Map<string, Receipt>()

export function find(id: string, sku: string, qty: number) {
  const receipt = receipts.get(id)
  if (receipt && (receipt.sku !== sku || receipt.qty !== qty)) throw Error('Conflicting request')
  return receipt
}

export function record(id: string, sku: string, qty: number, accepted: boolean) {
  receipts.set(id, { sku, qty, state: accepted ? 'held' : 'rejected' })
}

export function close(id: string) {
  const receipt = receipts.get(id)
  if (receipt?.state !== 'held') return
  receipt.state = 'released'
  return receipt
}
