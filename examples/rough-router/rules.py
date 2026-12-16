"""Shipment codes from a legacy scanner. A missing label is queued for correction."""


def destination(code):
    if code == "missing":
        return "RELABEL"
    if code == "bulk":
        return "FREIGHT"
    return "VAN"
