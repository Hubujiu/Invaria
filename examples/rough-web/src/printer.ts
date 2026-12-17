export class Usb {
  send(body: string) { return body.trim() }
}
export class Legacy {
  send(body: string) { return body.slice(0, 12) }
}

export function forward(device: any, body: string) {
  if (!body) throw new Error('empty slip')
  return device.send(body)
}
