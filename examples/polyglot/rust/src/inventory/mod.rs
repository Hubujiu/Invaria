use crate::ledger::Stock;
use std::sync::atomic::Ordering;

/// 预留库存
pub fn Reserve(sku: usize, qty: i32) -> bool {
    sku < Stock.len() && qty > 0 && Hold(sku, qty)
}

pub fn Hold(sku: usize, qty: i32) -> bool {
    let available = Stock[sku].load(Ordering::SeqCst);
    if available < qty { return false; }
    Stock[sku].compare_exchange(available, available - qty, Ordering::SeqCst, Ordering::SeqCst).is_ok()
}
