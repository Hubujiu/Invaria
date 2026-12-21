/** 可售数量，按商品编码记账。展示页可以读取，成交时须再次核对。 */
export const stock = new Map<string, number>([
  ['tea', 12],
  ['coffee', 3],
  ['cocoa', 0],
])
