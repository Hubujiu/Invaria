"""Record one run of the two bundled asyncio fixtures for everystate conform."""
import argparse
import asyncio
import hashlib
import json
from pathlib import Path
import runpy
import sys


PINS = {
    "broken": "e9f18a69aaa725d8b0980fd3f5d1ede38b2392ad5ce0b4e9565070b13c121f10",
    "fixed": "bd5024e0da9a63163704fd6f5bbd22d14a9334c530593bebce7c72700a281312",
}


async def observe(version):
    path = Path(__file__).resolve().parents[1] / (version + ".py")
    if path.is_symlink() or hashlib.sha256(path.read_bytes()).hexdigest() != PINS[version]:
        sys.exit("Expected the original fixture")
    reserve = runpy.run_path(str(path))["reserve"]
    confirmed = []
    phases = {"v_A": "start", "v_B": "start"}

    def record(action, outcome):
        print(json.dumps({"action": action, "state": {**phases, "v_confirmed": len(confirmed)},
                          "outcome": outcome, "customers": list(confirmed)}))

    def observe_return(frame, event, value):
        if frame.f_code is not reserve.__code__:
            return None
        # CPython reports a suspension at sleep(0) as a return event with value None.
        if event == "return":
            actor = frame.f_locals["customer"]
            var = "v_" + actor
            if value is None and frame.f_lineno == 7:
                action, phases[var] = "Check", "waiting"
            elif value == "CONFIRMED":
                action, phases[var] = "Confirm", "ok"
            elif value == "FULL":
                action = "RecheckFull" if phases[var] == "waiting" else "Full"
                phases[var] = "full"
            else:
                raise RuntimeError("Unexpected suspension or outcome")
            record("Act_" + actor + action, value)
        return observe_return

    record(None, None)
    previous = sys.gettrace()
    sys.settrace(observe_return)
    try:
        await asyncio.gather(reserve(confirmed, "A"), reserve(confirmed, "B"))
    finally:
        sys.settrace(previous)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("fixture", choices=PINS)
    asyncio.run(observe(parser.parse_args().fixture))
