func Checkout(_ sku: Int, _ qty: Int) -> Bool {
    return Inventory.Reserve(sku, qty)
}
