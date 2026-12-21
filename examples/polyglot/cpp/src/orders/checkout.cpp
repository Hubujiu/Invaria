#include "../inventory/api.hpp"

bool Checkout(int sku, int qty) {
    return inventory::Reserve(sku, qty);
}
