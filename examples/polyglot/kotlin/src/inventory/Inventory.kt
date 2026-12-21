package inventory

import ledger.Stock

/** 预留库存 */
fun Reserve(sku: Int, qty: Int): Boolean {
    return sku in 0..1 && qty > 0 && Hold(sku, qty)
}

fun Hold(sku: Int, qty: Int): Boolean {
    if (Stock[sku] < qty) return false
    Stock[sku] -= qty
    return true
}
