extern "C" {
    #[link_name = "Reserve"]
    fn reserve_native(sku: i32, qty: i32) -> i32;
}

#[cfg(not(feature = "fast"))]
macro_rules! reserve {
    (item $sku:expr, $qty:expr) => { unsafe { reserve_native($sku, $qty) != 0 } };
}

#[cfg(feature = "fast")]
macro_rules! reserve {
    (item $sku:expr, $qty:expr) => { $qty > 0 && unsafe { reserve_native($sku, $qty) != 0 } };
}

trait Port {
    fn submit(&self, sku: i32, qty: i32) -> bool;
}

struct Warehouse;
impl Port for Warehouse {
    fn submit(&self, sku: i32, qty: i32) -> bool {
        reserve!(item sku, qty)
    }
}

/// 下单时通过库存中心预留商品。
pub fn Checkout(sku: i32, qty: i32) -> bool {
    let port: &dyn Port = &Warehouse;
    port.submit(sku, qty)
}
