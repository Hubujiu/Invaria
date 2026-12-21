from ledger.data import Stock


def Available(sku: str) -> int:
    return Stock.get(sku, 0)
