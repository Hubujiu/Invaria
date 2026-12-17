"""Read packets or apply an Agent response to a generated graph."""

import argparse
import json
from pathlib import Path

from cli import publish
from project import context, packet

p = argparse.ArgumentParser()
p.add_argument("out", type=Path)
p.add_argument("--apply", type=Path)
p.add_argument("--offset", type=int, default=0)
p.add_argument("--limit", type=int, default=22)
p.add_argument("--query", default="")
p.add_argument("--node")
p.add_argument("--summary", action="store_true")
args = p.parse_args()
g = json.loads((args.out / "graph.json").read_bytes())
if args.apply:
    compare = args.out / "comparison.json"
    publish(
        args.out,
        g,
        json.loads(args.apply.read_bytes()),
        json.loads(compare.read_bytes()) if compare.exists() else None,
    )
elif args.node:
    print(json.dumps(context(g, args.node, args.offset), ensure_ascii=False))
elif args.summary:
    print(g["repo"], g["pin"], g["intro"])
    for f in g["view"]["features"][args.offset : args.offset + args.limit]:
        print(f["title"], len(f["actions"]), ", ".join(g["nodes"][i]["name"] for i in f["actions"][:5]))
else:
    print(json.dumps(packet(g, args.offset, args.limit, args.query), ensure_ascii=False))
