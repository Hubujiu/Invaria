"""Common setup for the pinned, read-only Saleor source extractors."""
import os
from pathlib import Path
import subprocess
import sys
import types

root = Path(__file__).resolve().parents[1]
repo = root / "output/sources/saleor"
pin = "b53cd6818e1bfa31037f27285a248bd89aa1dd06"

def check_tree():
    def git(*args):
        return subprocess.check_output(["git", "--no-replace-objects", *args], cwd=repo).strip()
    if git("rev-parse", "HEAD").decode() != pin or git("status", "--porcelain", "--untracked-files=normal"):
        raise RuntimeError("Regeneration expects the clean, pinned Saleor tree. Use a separate checkout to retain edits.")

def prepare(path=repo, database="postgresql://invaria@127.0.0.1:1/unused", tests=False):
    if "@127.0.0.1:" not in database:
        raise ValueError("Only the disposable local database can be used")
    sys.dont_write_bytecode = True
    sys.path.insert(0, str(path))
    for name in ["PYTEST_DB_URL", "PYTEST_XDIST_WORKER", "CELERY_RESULT_BACKEND", "REDIS_URL", "CACHE_URL",
                 "SOFT_MEMORY_LIMIT_IN_MB", "HARD_MEMORY_LIMIT_IN_MB"]:
        os.environ.pop(name, None)
    os.environ.update(DATABASE_URL=database, DATABASE_URL_REPLICA=database,
        DJANGO_SETTINGS_MODULE="saleor.tests.settings" if tests else "saleor.settings",
        DEBUG="True", SECRET_KEY="invaria-schema-only", OTEL_SDK_DISABLED="true",
        CELERY_BROKER_URL="memory://", AWS_EC2_METADATA_DISABLED="true", PYTHONDONTWRITEBYTECODE="1")
    if sys.platform == "win32":
        # Python for Windows has no POSIX resource module. No limits are requested.
        module = types.ModuleType("saleor.core.rlimit")
        def unsupported(a, b):
            if a is not None or b is not None:
                raise RuntimeError("POSIX resource limits unavailable on Windows")
        module.validate_and_set_rlimit = unsupported
        sys.modules[module.__name__] = module
