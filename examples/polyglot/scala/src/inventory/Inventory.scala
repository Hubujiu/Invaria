package shop

object Inventory {
  /** 预留库存 */
  def Reserve(sku: Int, qty: Int): Boolean = {
    sku >= 0 && sku < 2 && qty > 0 && Hold(sku, qty)
  }

  def Hold(sku: Int, qty: Int): Boolean = {
    if (Ledger.Stock(sku) < qty) return false
    Ledger.Stock(sku) -= qty
    true
  }
}
