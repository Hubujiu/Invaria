#include "../ledger/operations.h"

/// 余额充足时才扣减。
int Hold(int sku, int qty) {
    if (Stock[sku] < qty) return 0;
    DEBIT(sku, qty);
    return 1;
}
