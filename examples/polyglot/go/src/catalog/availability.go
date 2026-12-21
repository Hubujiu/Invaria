package catalog

import "ledger"

func Available(sku string) int {
	return ledger.Stock[sku]
}
