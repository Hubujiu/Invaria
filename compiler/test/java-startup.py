"""Compare only JVM launch profiles on trusted fixtures. Run on an idle Linux host."""
from base64 import b64encode
from hashlib import sha256
from pathlib import Path
import json
import os
import resource
import statistics
import subprocess
import time

ROOT = Path(__file__).resolve().parents[2]
ADAPTERS = ROOT / "compiler/adapters"
ENV = {key:os.environ[key] for key in ("HOME", "PATH", "TMPDIR") if key in os.environ}
ENV["LC_ALL"] = "C.UTF-8"
JAVA = os.environ.get("INVARIA_JAVA", "java")

def sample(name, extra=0):
    folder = ROOT / "examples" / name
    files = {str(f.relative_to(folder)): f.read_bytes() for f in folder.rglob("*.java")}
    for i in range(extra):
        body = files["src/orders/Checkout.java"].replace(b"class Checkout ", b"class Checkout%d " % i)
        files["src/orders/Checkout%d.java" % i] = body
    assert files
    payload = b"\n".join(k.encode() + b"\t" + b64encode(files[k]) for k in sorted(files))
    return payload, len(files), sum(map(len,files.values()))


def run(payload, flags):
    command = [JAVA, *flags, "-Duser.language=en", "-Dfile.encoding=UTF-8", "JavaAdapter.java"]
    before = resource.getrusage(resource.RUSAGE_CHILDREN)
    start = time.monotonic_ns()
    output = subprocess.run(command, env=ENV, cwd=ADAPTERS, input=payload, stdout=subprocess.PIPE,
                            check=True, timeout=120).stdout
    wall = (time.monotonic_ns() - start) / 1e6
    after = resource.getrusage(resource.RUSAGE_CHILDREN)
    cpu = 1000 * (after.ru_utime + after.ru_stime - before.ru_utime - before.ru_stime)
    return output, {"wallMs":round(wall), "cpuMs":round(cpu)}


def benchmark(name, extra=0):
    payload, n, size = sample(name, extra)
    reference = None
    measurements = {"default":[], "tier1":[]}
    flags = {"default":[], "tier1":["-XX:TieredStopAtLevel=1"]}
    for order in [list(flags), list(reversed(flags))]:
        for key in order:
            data, result = run(payload, flags[key])
            if reference is None:
                reference = data
            assert data == reference, (name, key, "adapter output changed")
            measurements[key].append(result)
    graph = json.loads(reference)
    assert size <= 256*1024, name
    assert len(graph["files"]) == n
    assert len(graph["calls"]) >= extra
    for key, rows in measurements.items():
        measurements[key] = dict(runs=rows, **{
            k:statistics.median(r[k] for r in rows) for k in rows[0]
        })
    return dict(project=name, syntheticCallers=extra, files=n, bytes=size, payload=len(payload), engine=graph["engine"],
                calls=len(graph["calls"]), factsSHA256=sha256(reference).hexdigest(), profiles=measurements)


if __name__ == "__main__":
    rows = []
    for project, extra in [("polyglot/java",0), ("boundaries/dispatch",0), ("boundaries/jdbc",0),
                           ("polyglot/java",1000)]:
        rows.append(benchmark(project, extra))
    print(json.dumps(rows, indent=2))
