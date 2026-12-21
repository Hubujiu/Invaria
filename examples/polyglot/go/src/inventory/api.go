package inventory

import "ledger"

// 预留库存
func Reserve(sku string, qty int) bool {
	return qty > 0 && Hold(sku, qty)
}

func Hold(sku string, qty int) bool {
	available := ledger.Stock[sku]
	if available < qty {
		return false
	}
	ledger.Stock[sku] = available - qty
	return true
}
