from ledger.data import Stock


def Reserve(sku: str, qty: int) -> bool:
    """预留库存"""
    return qty > 0 and Hold(sku, qty)


def Hold(sku: str, qty: int) -> bool:
    available = Stock.get(sku, 0)
    if available < qty:
        return False
    Stock[sku] = available - qty
    return True
