from django.db import models


class Stock(models.Model):
    """每个货号一条库存记录。"""

    sku = models.CharField(primary_key=True, max_length=40)
    quantity = models.PositiveIntegerField()

    class Meta:
        app_label = "ledger"
