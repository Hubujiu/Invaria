extern "C" {
    #[link_name = "Reserve"]
    fn reserve_native(sku: i32, qty: i32) -> i32;
}

/// 提交订单，请库存中心预留商品。
pub fn Checkout(sku: i32, qty: i32) -> bool {
    unsafe { reserve_native(sku, qty) != 0 }
}
