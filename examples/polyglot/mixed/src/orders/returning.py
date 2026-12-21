from returns.intake import Receive


def customer_return(sku: str, quantity: int) -> bool:
    return Receive(sku, quantity)
