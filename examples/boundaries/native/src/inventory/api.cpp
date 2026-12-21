#define ENTRY extern "C"
ENTRY int Hold(int sku, int qty);

struct Port {
    virtual int apply(int sku, int qty) = 0;
};
struct Writer : Port {
    int apply(int sku, int qty) override {
        return Hold(sku, qty);
    }
};

/// 预留库存。先校验商品编号和数量，再请求扣减。
ENTRY int Reserve(int sku, int qty) {
    if (sku < 0 || sku >= 2 || qty <= 0) return 0;
    Writer writer;
    Port& port = writer;
    return port.apply(sku, qty);
}
