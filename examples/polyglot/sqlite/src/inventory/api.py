import sqlite3


def Reserve(sku, qty):
    """只允许预留正整数件。"""
    return type(qty) is int and qty > 0 and Hold(sku, qty)


def Hold(sku, qty):
    db = sqlite3.connect("warehouse.db")
    try:
        with db:
            return db.execute(
                "UPDATE Stock SET quantity = quantity - ? WHERE sku = ? AND quantity >= ?",
                (qty, sku, qty),
            ).rowcount == 1
    finally:
        db.close()
