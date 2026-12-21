require_relative '../ledger/data'

module Catalog
  def self.Available(sku)
    sku.between?(0, 1) ? Ledger::Stock[sku] : 0
  end
end
