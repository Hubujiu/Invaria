"""Several generations of adapters consume the same small protocol."""
from rules import destination as channel


def load_today(code):
    lane = channel(code)
    if lane == "FREIGHT":
        return "pallet"
    elif lane == "VAN":
        return "truck"


def load_tomorrow(code):
    lane = channel(code)
    if lane == "FREIGHT":
        return "pallet"
    elif lane == "VAN":
        return "truck"
    return "counter"


def inspect(code):
    lane = channel(code)
    if lane in {"VAN", "FREIGHT"}:
        return "ok"
    if lane == "RELABEL":
        return "check"


def walk_in():
    lane = channel("local")
    if lane == "VAN":
        return "drive"


def route_custom(channel, code):
    lane = channel(code)
    if lane == "VAN":
        return "drive"


def ignored_by_design(code):
    lane = channel(code)
    if lane == "VAN":
        return "drive"
    return None
