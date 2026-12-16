"""Isolated, disposable PostgreSQL for reproducing the local development proofs."""
import contextlib
from pathlib import Path
import os
import socket
import secrets
import subprocess
import tempfile

from saleor_env import root

@contextlib.contextmanager
def postgres(bin_dir):
    # Never connect to an existing installation or consume user-supplied URLs.
    executables = Path(bin_dir).resolve(strict=True)
    cmd = lambda name: str(executables / (name + (".exe" if os.name == "nt" else "")))
    with tempfile.TemporaryDirectory(dir=root / "output", prefix="invaria-pg-") as temp:
        folder = Path(temp)
        cluster = folder / "data"
        log = folder / "server.log"
        password = secrets.token_hex(24)
        key = folder / "initial"
        key.write_text(password + "\n", encoding="ascii")
        def pg(name, *args):
            # pg_ctl on Windows passes inherited pipe handles to postgres. Use
            # files so a healthy server does not keep communicate() blocked.
            with (folder / "control.log").open("ab") as out:
                subprocess.run([cmd(name), *args], cwd=folder, timeout=100, check=True,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                    stdin=subprocess.DEVNULL, stdout=out, stderr=out)
        try:
            pg("initdb", "-D", cluster, "-E", "UTF8", "--no-locale", "--no-sync", "-U", "invaria",
                "--auth=scram-sha-256", "--pwfile", key)
            key.unlink()
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                port = sock.getsockname()[1]
            pg("pg_ctl", "-D", cluster, "-l", log, "-w", "-o",
               f"-h 127.0.0.1 -p {port} -F -c max_connections=35 -c shared_buffers=32MB", "start")
        except (subprocess.CalledProcessError,subprocess.TimeoutExpired):
            if (cluster/"postmaster.pid").exists():
                pg("pg_ctl", "-D", cluster, "-m", "fast", "-w", "stop")
            raise RuntimeError((folder/"control.log").read_text(errors="replace")[-1200:]) from None
        try:
            yield f"postgresql://invaria:{password}@127.0.0.1:{port}/postgres"
        finally:
            pg("pg_ctl", "-D", cluster, "-m", "fast", "-w", "stop")
