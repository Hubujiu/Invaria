"""Portable ZIP output with stable metadata and no host file ownership or mtime."""

from pathlib import Path, PurePosixPath
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


class ReleaseZip(ZipFile):
    def __init__(self, destination):
        super().__init__(destination, "w", ZIP_DEFLATED, compresslevel=6)
        self.members = set()

    def writestr(self, name, data, compress_type=ZIP_DEFLATED):
        if (not name or name in self.members or PurePosixPath(name).is_absolute()
                or "\\" in name or ".." in PurePosixPath(name).parts):
            raise ValueError(f"Invalid or duplicate ZIP path: {name!r}")
        self.members.add(name)
        entry = ZipInfo(name)
        entry.create_system = 3
        entry.external_attr = 0o100644 << 16
        super().writestr(entry, data, compress_type=compress_type, compresslevel=6)

    def write(self, path, name, compress_type=ZIP_DEFLATED):
        path = Path(path)
        if path.is_symlink() or not path.is_file():
            raise ValueError(f"Only regular files are packaged: {path}")
        self.writestr(name, path.read_bytes(), compress_type)
