#include "api.hpp"
#include "../ledger/data.hpp"

namespace inventory {
    /// 预留库存
    bool Reserve(int sku, int qty) {
        return sku >= 0 && sku < 2 && qty > 0 && Hold(sku, qty);
    }

    bool Hold(int sku, int qty) {
        if (ledger::Stock[sku] < qty) return false;
        ledger::Stock[sku] -= qty;
        return true;
    }
}
