package catalog

import ledger.Stock

fun Available(sku: Int): Int {
    return if (sku in 0..1) Stock[sku] else 0
}
