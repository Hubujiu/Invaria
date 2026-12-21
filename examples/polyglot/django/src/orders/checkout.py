from inventory.api import Reserve


def Checkout(sku, qty):
    """订单只提交预留请求。"""
    return Reserve(sku, qty)
