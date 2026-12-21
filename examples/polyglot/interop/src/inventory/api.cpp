extern "C" int Hold(int sku, int qty);

/// 预留库存。先校验商品编号和数量，再请求扣减。
extern "C" int Reserve(int sku, int qty) {
    if (sku < 0 || sku >= 2 || qty <= 0) return 0;
    return Hold(sku, qty);
}
