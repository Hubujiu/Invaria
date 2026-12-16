"""旧柜台漏了复核结果。新柜台保留同一规则，补齐人工通道。"""
from policy import assess as decide


def sort_parcel(weight, barcode, restricted):
    state = decide(weight, barcode, restricted)
    match state:
        case "ROUTE":
            return "belt"
        case "REJECT":
            return "bin"


def sort_checked(weight, barcode, restricted):
    state = decide(weight, barcode, restricted)
    match state:
        case "ROUTE":
            return "belt"
        case "REJECT":
            return "bin"
        case "REVIEW":
            return "inspector"


def sort_with_fallback(weight, barcode, restricted):
    state = decide(weight, barcode, restricted)
    if state == "ROUTE":
        return "belt"
    return "manual"
