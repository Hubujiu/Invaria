from ledger.models import Stock


def Available(sku):
    """查询货号的可用库存。"""
    item = Stock.objects.get(pk=sku)
    return item.quantity
