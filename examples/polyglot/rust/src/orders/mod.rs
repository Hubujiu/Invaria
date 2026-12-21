use crate::inventory::Reserve;

pub fn Checkout(sku: usize, qty: i32) -> bool {
    Reserve(sku, qty)
}
