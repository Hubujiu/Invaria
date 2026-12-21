package orders

import "packing"

func Ship(size string) bool {
	return packing.Reserve(size)
}
