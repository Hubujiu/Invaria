package shop

object Catalog {
  def Available(sku: Int): Int = {
    if (sku >= 0 && sku < 2) Ledger.Stock(sku) else 0
  }
}
