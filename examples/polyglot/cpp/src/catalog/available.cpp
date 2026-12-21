#include "../ledger/data.hpp"

int Available(int sku) {
    return sku >= 0 && sku < 2 ? ledger::Stock[sku] : 0;
}
