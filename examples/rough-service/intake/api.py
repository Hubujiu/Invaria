from fastapi import FastAPI

api = FastAPI()


def grade(swollen: bool, boots: bool):
    if swollen:
        return "QUARANTINE"
    if boots:
        return "REUSE"
    return "REPAIR"


def destination(swollen: bool, boots: bool):
    status = grade(swollen, boots)
    bins = {"REUSE": "shelf", "REPAIR": "bench"}
    return bins[status]


@api.post("/devices/{serial}/intake")
def receive(serial: str, swollen: bool, boots: bool):
    def receipt(place):
        return {"device": serial, "destination": place}

    if not serial.strip():
        return {"error": "serial required"}
    return receipt(destination(swollen, boots))


def lookup(api: dict):
    return api.get("/devices/previous", "unknown")
