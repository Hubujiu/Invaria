package packing

import "ledger"

// 预留纸箱
func Reserve(size string) bool {
	if ledger.Boxes[size] <= 0 {
		return false
	}
	Hold(size)
	return true
}

func Hold(size string) {
	ledger.Boxes[size]--
}
