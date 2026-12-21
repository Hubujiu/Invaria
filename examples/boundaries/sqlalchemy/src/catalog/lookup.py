import sqlalchemy as sa
from sqlalchemy.orm import Session
from ledger.models import engine, Stock


def Available(sku: str) -> int:
    with Session(engine) as session:
        return session.scalar(sa.select(Stock.quantity).where(Stock.sku == sku)) or 0
