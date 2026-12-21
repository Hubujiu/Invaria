#include "../ledger/data.h"

int Available(int sku) {
    return sku >= 0 && sku < 2 ? Stock[sku] : 0;
}
