use std::sync::atomic::AtomicI32;

pub static Stock: [AtomicI32; 2] = [AtomicI32::new(12), AtomicI32::new(0)];
