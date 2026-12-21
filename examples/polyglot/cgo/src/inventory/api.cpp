extern "C" int Hold(int sku, int qty);

/// 只受理已登记的商品。
extern "C" int Validate(int sku, int qty) {
    if (sku < 0 || sku >= 2) return 0;
    return Hold(sku, qty);
}
