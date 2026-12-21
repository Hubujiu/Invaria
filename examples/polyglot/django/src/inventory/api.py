from django.db.models import F
from ledger.models import Stock


def Reserve(sku, qty):
    """只接受正数，在一次数据库更新中判断余额并预留库存。"""
    if qty <= 0:
        return False
    return Hold(sku, qty)


def Hold(sku, qty):
    """用数量条件阻止并发请求把余额扣成负数。"""
    eligible = Stock.objects.filter(pk=sku, quantity__gte=qty)
    return eligible.update(quantity=F("quantity") - qty) == 1
