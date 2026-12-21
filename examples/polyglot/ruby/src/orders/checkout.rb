require_relative '../inventory/api'

module Orders
  def self.Checkout(sku, qty)
    Inventory.Reserve(sku, qty)
  end
end
