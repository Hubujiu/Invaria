#include "api.h"
#include "../ledger/data.h"

/// 预留库存
int Reserve(int sku, int qty) {
    return sku >= 0 && sku < 2 && qty > 0 && Hold(sku, qty);
}

int Hold(int sku, int qty) {
    if (Stock[sku] < qty) return 0;
    Stock[sku] -= qty;
    return 1;
}
