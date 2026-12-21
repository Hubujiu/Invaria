extern "C" {
    fn Validate(sku: i32, qty: i32) -> i32;
}

/// 接受正数件的预留申请。
#[no_mangle]
pub extern "C" fn Reserve(sku: i32, qty: i32) -> i32 {
    if qty <= 0 { return 0; }
    unsafe { Validate(sku, qty) }
}
