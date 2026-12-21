// Trusted test oracle only. Observe every new handle without rewriting
// the analyzed expressions, including connections opened in helpers.
mod probes {
    #![allow(unused_variables, unused_mut, unused_assignments)]
    include!("catalog/probes.rs");
}

use rusqlite::{auto_extension, ffi, Connection, OptionalExtension, Result};
use rusqlite::trace::{TraceEvent, TraceEventCodes};
use std::ffi::{c_char, c_int, c_void, CStr};
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::Mutex;

static EVENT: AtomicI32 = AtomicI32::new(0);
static STATEMENTS: Mutex<Vec<String>> = Mutex::new(Vec::new());

fn trace(event: TraceEvent<'_>) {
    if let TraceEvent::Stmt(_, sql) = event {
        STATEMENTS.lock().unwrap().push(sql.to_owned());
    }
}

unsafe extern "C" fn update(
    _: *mut c_void,
    op: c_int,
    db: *const c_char,
    table: *const c_char,
    _: i64,
) {
    // SQLite supplies NUL-terminated strings valid for the callback.
    let expected = !db.is_null() && !table.is_null()
        && unsafe { CStr::from_ptr(db) }.to_bytes() == b"main"
        && unsafe { CStr::from_ptr(table) }.to_bytes() == b"warehouse_stock";
    if !expected || EVENT.compare_exchange(0, op, Ordering::SeqCst, Ordering::SeqCst).is_err() {
        EVENT.store(-1, Ordering::SeqCst);
    }
}

unsafe extern "C" fn attach(
    db: *mut ffi::sqlite3,
    error: *mut *mut c_char,
    _: *const ffi::sqlite3_api_routines,
) -> c_int {
    // Use rusqlite's panic boundary and non-owning Connection to install a
    // process-lifetime tracer. No SQL or new connections in the callback.
    unsafe { ffi::sqlite3_update_hook(db, Some(update), std::ptr::null_mut()) };
    unsafe { auto_extension::init_auto_extension(db, error, |conn| {
        conn.trace_v2(TraceEventCodes::SQLITE_TRACE_STMT, Some(trace));
        Ok(())
    }) }
}

fn main() -> Result<()> {
    let file = "warehouse.db";
    if let Some(id) = std::env::args().nth(1) {
        // This single-use process has no other handlers or worker threads.
        unsafe { auto_extension::register_auto_extension(attach)? };
        let run: fn(&str, &str) -> Result<()> = include!("dispatch.rs");
        run("UPDATE warehouse_stock SET quantity=0 WHERE sku='tea'", file)?;
        assert!(auto_extension::cancel_auto_extension(attach));
    }
    let op = match EVENT.load(Ordering::SeqCst) {
        0 => "",
        ffi::SQLITE_UPDATE => "UPDATE",
        ffi::SQLITE_INSERT => "INSERT",
        ffi::SQLITE_DELETE => "DELETE",
        _ => panic!("Multiple or unrelated row events"),
    };
    let db = Connection::open(file)?;
    let left: Option<i64> = db.query_row(
        "SELECT quantity FROM warehouse_stock WHERE sku='tea'", [], |r| r.get(0)
    ).optional()?;
    print!("{}\t{}\t{}", rusqlite::version(), op, left.map_or("null".to_owned(), |n| n.to_string()));
    for sql in STATEMENTS.lock().unwrap().iter() {
        print!("\t");
        for byte in sql.bytes() { print!("{byte:02x}"); }
    }
    println!();
    Ok(())
}
