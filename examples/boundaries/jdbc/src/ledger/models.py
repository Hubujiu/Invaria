import sqlalchemy as sa

engine = sa.create_engine("sqlite:///warehouse.db")
metadata = sa.MetaData()

# 每个商品只有一条可售余额。
Stock = sa.Table(
    "warehouse_stock", metadata,
    sa.Column("sku", sa.String, primary_key=True),
    sa.Column("quantity", sa.Integer, nullable=False),
)
