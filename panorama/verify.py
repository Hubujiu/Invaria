"""Rebuild a local report from Git objects and compare all delivered bytes."""

import argparse
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from cli import identify, publish
from compare import compare
from extract import analyze
from project import prepare


def verify(repo, report):
    labels = json.loads((report / "labels.json").read_bytes())
    graph = prepare(analyze(repo.resolve(), labels["pin"]))
    graph["repo"] = identify(repo)
    comparison = None
    files = ["graph.json", "labels.json", "index.html"]
    if (report / "comparison.json").exists():
        saved = json.loads((report / "comparison.json").read_bytes())
        comparison = compare(repo, graph, saved["number"], saved["base"])
        files.append("comparison.json")
    with TemporaryDirectory() as scratch:
        publish(Path(scratch), graph, labels, comparison)
        for file in files:
            if (report / file).read_bytes() != (Path(scratch) / file).read_bytes():
                raise ValueError(f"rebuild mismatch: {file}")
    return files


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("repo", type=Path)
    parser.add_argument("report", type=Path)
    args = parser.parse_args()
    print("Verified", *verify(args.repo, args.report))
