"""取号机。柜台满员时要通知客户排队。"""


def state(free):
    if free < 0:
        return "CLOSED"
    if free == 0:
        return "WAITING"
    return "READY"


def submit(free):
    ticket = state(free)
    match ticket:
        case "READY":
            return "enter"
        case "CLOSED":
            return "leave"


def complete(free):
    ticket = state(free)
    if ticket == "READY":
        return "enter"
    if ticket == "CLOSED":
        return "leave"
    return "queue"
