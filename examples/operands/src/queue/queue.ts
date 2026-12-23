export const ready = ['apple', 'pear']
export const backlog = ['lime']

export function next() {
  return ready.pop()
}

export function discard() {
  ready.pop()
}

function take(source: string[]) {
  return source
}

export function retry() {
  return take(backlog).pop()
}
