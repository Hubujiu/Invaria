#pragma once
namespace inventory {
    bool Reserve(int sku, int qty);
    bool Hold(int sku, int qty);
}
