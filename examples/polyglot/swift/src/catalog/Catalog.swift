func Available(_ sku: Int) -> Int {
    return sku >= 0 && sku < 2 ? Ledger.Stock[sku] : 0
}
