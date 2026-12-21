from inventory.api import Reserve


def Checkout(sku: str, qty: int) -> bool:
    return Reserve(sku, qty)
