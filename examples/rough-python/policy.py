"""包裹分拣规则。空条码拒收，受限物品交人工复核。"""
from typing import Literal


def assess(weight, barcode, restricted) -> Literal["ROUTE", "REJECT", "REVIEW"]:
    if weight < 0:
        raise ValueError("invalid weight")
    if not barcode:
        return "REJECT"
    if restricted:
        return "REVIEW"
    return "ROUTE"
