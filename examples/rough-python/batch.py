"""单件重量无效时继续分拣，达到批量上限时停止。"""
import counter
from devices import print_label


def process(parcels, device, limit):
    printed = []
    for parcel in parcels:
        if len(printed) >= limit:
            break
        try:
            lane = counter.sort_checked(*parcel)
        except ValueError:
            continue
        printed.append(print_label(device, lane))
    return printed
