package orders

/*
extern int Reserve(int sku, int qty);
*/
import "C"

// Checkout 从门店申请预留。
func Checkout(sku, qty int32) bool {
	return C.Reserve(C.int(sku), C.int(qty)) == 1
}
