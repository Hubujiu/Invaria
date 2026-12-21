import sqlalchemy as sa
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, sessionmaker

engine = sa.create_engine("sqlite:///warehouse.db")
Sessions = sessionmaker(bind=engine)


class Base(DeclarativeBase):
    pass


class Stock(Base):
    """每个商品可预留的件数。"""
    __tablename__ = "warehouse_stock"
    sku: Mapped[str] = mapped_column(primary_key=True)
    quantity: Mapped[int] = mapped_column(nullable=False)
