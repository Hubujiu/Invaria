from ledger.quarantine import Returned


def Receive(sku: str, quantity: int) -> bool:
    """退货待检"""
    if quantity <= 0:
        return False
    _record(sku, quantity)
    return True


def _record(sku: str, quantity: int) -> None:
    Returned[sku] = Returned.get(sku, 0) + quantity
