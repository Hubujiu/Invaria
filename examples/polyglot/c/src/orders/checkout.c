#include "../inventory/api.h"

int Checkout(int sku, int qty) {
    return Reserve(sku, qty);
}
