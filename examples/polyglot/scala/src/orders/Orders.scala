package shop

object Orders {
  def Checkout(sku: Int, qty: Int): Boolean = {
    Inventory.Reserve(sku, qty)
  }
}
