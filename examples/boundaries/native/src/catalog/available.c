#include "../ledger/operations.h"

int Available(int sku) {
    if (sku < 0 || sku >= 2) return 0;
#if FAST
    return ITEM(sku);
#else
    return Stock[sku];
#endif
}
