package orders

import inventory.Reserve

fun Checkout(sku: Int, qty: Int): Boolean {
    return Reserve(sku, qty)
}
