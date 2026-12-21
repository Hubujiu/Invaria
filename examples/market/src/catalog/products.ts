const products = [
  { sku: 'tea', name: '茉莉花茶', cents: 3200 },
  { sku: 'coffee', name: '手冲咖啡', cents: 4600 },
  { sku: 'cocoa', name: '热可可', cents: 2600 },
]

export function lookup(sku: string) {
  const product = products.find(item => item.sku === sku)
  if (!product) throw Error('Unknown product')
  return product
}
