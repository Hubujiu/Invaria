require_relative '../ledger/data'

module Inventory
  # 预留库存
  def self.Reserve(sku, qty)
    sku.between?(0, 1) && qty.positive? && self.Hold(sku, qty)
  end

  def self.Hold(sku, qty)
    return false if Ledger::Stock[sku] < qty
    Ledger::Stock[sku] -= qty
    true
  end
end
