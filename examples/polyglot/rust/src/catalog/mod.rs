use crate::ledger::Stock;
use std::sync::atomic::Ordering;

pub fn Available(sku: usize) -> i32 {
    if sku >= 2 { return 0; }
    Stock[sku].load(Ordering::SeqCst)
}
