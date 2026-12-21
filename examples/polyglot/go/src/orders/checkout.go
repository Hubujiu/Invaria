package orders

import "inventory"

func Checkout(sku string, qty int) bool {
	return inventory.Reserve(sku, qty)
}
