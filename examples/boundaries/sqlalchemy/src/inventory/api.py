from sqlalchemy import update
from ledger.models import Sessions, Stock


def Reserve(sku: str, qty: int) -> bool:
    """只有库存足够时才扣减并提交。"""
    return qty > 0 and Hold(sku, qty)


def Hold(sku: str, qty: int) -> bool:
    statement = (update(Stock)
                 .where(Stock.sku == sku, Stock.quantity >= qty)
                 .values(quantity=Stock.quantity - qty))
    with Sessions.begin() as session:
        return session.execute(statement).rowcount == 1
