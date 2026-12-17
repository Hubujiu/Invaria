"""JavaScript and TypeScript facts from a pinned, isolated TypeScript compiler."""
from hashlib import sha256
import os
from pathlib import Path
import tempfile

from facts_native import executable, parse, project

HERE = Path(__file__).resolve().parent
# SHA-256 of lib/typescript.js from the official typescript@5.9.3 npm archive.
COMPILER_SHA256 = "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675"


def compiler():
    configured = os.getenv("INVARIA_TYPESCRIPT")
    locations = ([Path(configured)] if configured else
                 [parent / "node_modules/typescript/lib/typescript.js"
                  for parent in [HERE.parent, HERE.parent.parent.parent]])
    for path in locations:
        if not path.is_absolute() or not path.is_file():
            continue
        raw = path.read_bytes() if path.stat().st_size < 16*1024*1024 else b""
        if sha256(raw).hexdigest() != COMPILER_SHA256:
            raise RuntimeError("TypeScript 编译器校验失败，请使用官方 typescript@5.9.3")
        return raw
    raise RuntimeError("缺少 typescript@5.9.3。请在 Skill 目录安装，或用 INVARIA_TYPESCRIPT 指定 lib/typescript.js 的绝对路径")


def analyze(root: Path, paths: list[str]) -> dict:
    node = executable("INVARIA_NODE", "node")
    # Run the exact verified bytes. No package.json, loader, global module
    # lookup or target filesystem access is needed by the compiler.
    with tempfile.TemporaryDirectory(prefix="invaria-ts-") as temp:
        folder = Path(temp).resolve()
        parser, library = folder / "facts_web.mjs", folder / "typescript.cjs"
        parser.write_bytes((HERE / parser.name).read_bytes())
        library.write_bytes(compiler())
        command = [node, "--no-global-search-paths", "--permission", "--allow-fs-read=" + str(folder),
                   str(parser), str(library)]
        return project(parse(command, root, paths))
