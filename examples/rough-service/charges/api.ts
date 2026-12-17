import express from 'express'

export const app = express()

function cost(months: number, parts: number) {
  if (parts < 0 || months < 0) return null
  if (months < 12) return 0
  return parts + 20
}

function quote(req, res) {
  const amount = cost(Number(req.query.months), Number(req.query.parts))
  if (amount === null) return res.status(400).send('invalid')
  if (amount === 0) return res.send('covered')
  return res.json({ amount })
}

app.get('/devices/:serial/estimate', quote)

export function mountAlias(path: string) {
  app.get(path, quote)
}

export function cached(app: Map<string, number>) {
  return app.get('/devices/latest/estimate')
}
