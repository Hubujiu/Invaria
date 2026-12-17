"""Go facts using only go/ast, go/parser and go/types in the local Go toolchain."""
import os
from pathlib import Path
import sys
import tempfile
from facts_native import executable, parse, project


def analyze(root: Path, paths: list[str]) -> dict:
    # Run exactly our helper in an empty directory. Disable workspace/config
    # discovery, cgo, VCS stamping, automatic toolchain downloads and proxies.
    command = [executable("INVARIA_GO", "go"), "run", "-buildvcs=false",
               str(Path(__file__).resolve().with_suffix(".go"))]
    # Isolate the toolchain's per-user telemetry setting as well as module
    # discovery. Go can still reuse its normal standard-library build cache.
    with tempfile.TemporaryDirectory(prefix="invaria-go-") as home:
        environment = dict(GO111MODULE="off", GOENV="off", GOWORK="off", GOFLAGS="",
                           GOPROXY="off", GOSUMDB="off", GOVCS="*:off", GOTOOLCHAIN="local",
                           CGO_ENABLED="0", HOME=home, USERPROFILE=home, APPDATA=home, XDG_CONFIG_HOME=home)
        if sys.platform == "darwin":
            environment["GOCACHE"] = str(Path.home() / "Library/Caches/go-build")
        elif os.name != "nt" and "XDG_CACHE_HOME" not in os.environ:
            environment["XDG_CACHE_HOME"] = str(Path.home() / ".cache")
        try:
            return project(parse(command, root, paths, environment))
        except RuntimeError as error:
            raise RuntimeError(f"Go 静态分析需要官方 Go 1.20+，可用 INVARIA_GO 指定绝对路径。{error}") from error
