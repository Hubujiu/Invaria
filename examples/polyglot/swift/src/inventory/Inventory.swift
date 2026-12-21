enum Inventory {
    /// 预留库存
    static func Reserve(_ sku: Int, _ qty: Int) -> Bool {
        return sku >= 0 && sku < 2 && qty > 0 && Hold(sku, qty)
    }

    static func Hold(_ sku: Int, _ qty: Int) -> Bool {
        if Ledger.Stock[sku] < qty { return false }
        Ledger.Stock[sku] -= qty
        return true
    }
}
