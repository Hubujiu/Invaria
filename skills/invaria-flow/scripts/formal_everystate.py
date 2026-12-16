"""Optional cross-check of generated specs against the native npm release."""

import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile


VERSION = "0.4.12"
# SHA256 of package/native/<platform>/everystate[.exe]. See references/formal.md.
BINARY_HASHES = {
    "linux-x64": "4d942559879e793b77c73b3d413ddd20dd39b364c914f0aa5f083b667017ca9d",
    "linux-arm64": "22fe5fc3f268cad566b8e7db0ea26ede2ec1441a578e02d78202edf5c5ec299c",
    "darwin-x64": "465fff6e2a65d3fa46daa25244126406bc3350f5fb9dbc520ad150418011dc62",
    "darwin-arm64": "ea787e1e6444cbe2869d8991259aadad9e3ac4a703b7fb71d0b3f907b1daa578",
    "win32-x64": "abf4324aefd536551d8145c2e0f91fd5e1e0c47ffc1943b54a3a759248c0a7cd",
}
_ERRORS = {
    "timeout": "everystate 超时，复核未完成。",
    "failed": "everystate 未产生有效结果，请检查平台和运行环境。",
    "mismatch": "everystate 与本地枚举的结论、计数或轨迹不一致，请复核模型。",
}


def _state(values):
    return {"v_" + key: str(v).upper() if type(v) is bool else json.dumps(v) for key, v in values.items()}


def _expected(result):
    expected = dict(status="ok", exit=0, distinct=result["distinct"], generated=result["generated"])
    if result["status"] == "counterexample":
        expected.update(status="invariant", exit=12, name="Safe_" + result["invariant"]["id"])
        expected["trace"] = [{"action": None, "state": _state(result["initial"])}]
        expected["trace"].extend({"action": "Act_" + step["action"], "state": _state(step["after"])}
                                 for step in result["trace"])
    return expected


def attach_check(result, digest, error=None):
    """Attach only facts that can be replayed from the local state-space search."""
    if digest not in BINARY_HASHES.values() or result["status"] == "inconclusive":
        raise ValueError("外部检查器指纹或适用范围无效")
    result.update(checker="everystate", checkerVersion=VERSION, checkerSha256=digest, crossCheck="invaria-bfs")
    if error is not None:
        if error not in _ERRORS:
            raise ValueError("未知外部检查错误")
        result.update(status="inconclusive", reason=_ERRORS[error], exhaustive=False, trace=[],
                      external={"error": error})
        return
    expected = _expected(result)
    expected.pop("trace", None)  # Same actions and typed values as the source-bound trace.
    result["external"] = expected


def cross_check(result, binary):
    if not binary.is_file() or binary.stat().st_size > 8 * 1024 * 1024:
        raise ValueError("请指定 everystate@0.4.12 原生程序")
    data = binary.read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    if digest not in BINARY_HASHES.values():
        raise ValueError("everystate@0.4.12 原生程序 SHA256 不匹配")
    with tempfile.TemporaryDirectory(prefix="invaria-model-") as tmp:
        here = Path(tmp)
        # Run a copy of the bytes we actually verified, with no target files or module paths.
        exe = here / ("everystate.exe" if os.name == "nt" else "everystate")
        exe.write_bytes(data)
        exe.chmod(0o700)
        for ext, text in result["spec"].items():
            (here / ("Rough." + ext)).write_text(text, "utf-8", newline="\n")
        try:
            with tempfile.TemporaryFile() as output:
                proc = subprocess.run([str(exe), "-json", "Rough.tla"], cwd=here, timeout=15,
                                      stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.DEVNULL,
                                      env={k: os.environ[k] for k in ("SYSTEMROOT", "TEMP", "TMP") if k in os.environ})
                if output.tell() > 16 * 1024 * 1024:
                    raise ValueError("oversized result")
                output.seek(0)
                checked = json.load(output)
            if not isinstance(checked, dict):
                raise ValueError("invalid result")
        except subprocess.TimeoutExpired:
            return attach_check(result, digest, "timeout")
        except (ValueError, OSError):
            return attach_check(result, digest, "failed")
    expected = _expected(result)
    checked["exit"] = proc.returncode
    match = all(checked.get(k) == v for k, v in expected.items())
    if checked.get("warnings") or (proc.returncode == 0 and (checked.get("queue") != 0 or checked.get("trace"))):
        match = False
    attach_check(result, digest, None if match else "mismatch")
