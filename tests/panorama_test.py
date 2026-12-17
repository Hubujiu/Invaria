"""Contract tests for cold analysis, scoped labels, navigation data and diff attribution."""

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "panorama"))
from cli import online_labels, publish
from compare import compare
from extract import analyze
from project import SCHEMA, packet, prepare, project, validate

CODE = """class Index:
    def assign(self, value):
        self.current = value
    def import_one(self, doc):
        self.assign(doc)
    def import_many(self, docs):
        for doc in docs:
            if doc is None:
                raise ValueError
            self.assign(doc)
    def reset(self):
        self.current = None
    def read(self):
        return self.current
    def ambiguous(self, other):
        other.current = 3
        other.assign(4)
"""


class Analysis(unittest.TestCase):
    def git(self, *cmd):
        return subprocess.check_output(
            ["git", "-C", str(self.root), *cmd],
            text=True,
            env={
                **{k: v for k, v in os.environ.items() if not k.startswith("GIT_")},
                "GIT_CONFIG_GLOBAL": os.devnull,
                "GIT_CONFIG_NOSYSTEM": "1",
            },
        ).strip()

    def pin(self):
        self.git("add", "-A")
        self.git("-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "-qm", "snapshot")
        return self.git("rev-parse", "HEAD")

    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.root = Path(d.name)
        self.git("init", "-q")
        (self.root / "index.py").write_text(CODE)
        (self.root / "README.md").write_text(
            "# Example\n\nA document index. </script><script>boom()</script>"
        )
        (self.root / "answers.flow.json").write_text('{"labels": ["pretend"]}')
        (self.root / "setup.py").write_text("raise SystemExit('do not execute')")
        self.base = self.pin()
        self.g = project(prepare(analyze(self.root, self.base)))
        self.g["repo"] = "example"
        self.byname = {n["name"]: n for n in self.g["nodes"].values() if n["kind"] in {"entity", "action"}}
        self.doc = dict(schema=SCHEMA, pin=self.base, labels=[])

    def test_pinned_objects_only(self):
        (self.root / "index.py").write_text("class Uncommitted: pass")
        next_graph = project(prepare(analyze(self.root, self.base)))
        self.assertNotIn("answers.flow.json", next_graph["files"])
        self.assertEqual(self.g["nodes"], next_graph["nodes"])
        self.assertFalse(self.g["runtimeObserved"])
        for site in self.g["evidence"].values():
            self.assertEqual(site["pin"], self.base)
            self.assertLessEqual(1, site["line"])
            self.assertLessEqual(site["end"], len(self.g["files"][site["file"]]))
        for edge in self.g["edges"]:
            self.assertIn(edge["src"], self.g["nodes"])
            self.assertIn(edge["ref"], self.g["evidence"])
            if edge["dst"]:
                self.assertIn(edge["dst"], self.g["nodes"])
        out = self.root / "report"
        publish(out, self.g, self.doc)
        self.assertNotIn("boom()", (out / "index.html").read_text())

    def test_shared_state_and_unbound_receivers(self):
        i = self.byname["Index.current"]["id"]
        access = self.g["access"][i]
        self.assertEqual(len(access["via"]), 2)
        self.assertEqual(access["shared"], [self.byname["Index.assign"]["id"]])
        self.assertEqual(len(access["direct"]), 3)
        self.assertEqual(len(access["unknown"]), 1)
        self.assertGreaterEqual(len(self.g["view"]["reverse"][i]), 5)
        unresolved = [e for e in self.g["edges"] if e.get("symbol") == "other.assign"]
        self.assertEqual(len(unresolved), 1)
        self.assertIsNone(unresolved[0]["dst"])
        events = {n.get("role") for n in self.g["nodes"].values() if n["kind"] == "event"}
        self.assertTrue({"failure", "loop", "condition", "result"} <= events)

    def test_agent_validation_and_unknowns(self):
        a = self.byname["Index.assign"]
        entity = self.byname["Index.current"]
        base = dict(kind="capability", text="store", refs=[a["ref"]], ids=[a["id"]])
        good = dict(
            base, kind="virtual", values=[a["id"] + ".value"], refs=[a["ref"], a["parameters"][0]["ref"]]
        )
        for bad in [
            dict(base, refs=["invented"]),
            dict(base, ids=[entity["id"]]),
            dict(base, calls=[a["id"]]),
            dict(good, values=["NotATable.x"]),
            dict(base, kind="virtual"),
            dict(base, refs=[]),
            dict(base, ids=["bad"]),
        ]:
            with self.assertRaises(ValueError):
                validate(self.g, dict(self.doc, labels=[bad]))
        with self.assertRaises(ValueError):
            validate(self.g, dict(self.doc, pin="0" * 40))
        with self.assertRaises(ValueError):
            validate(self.g, dict(self.doc, labels=[base]), set())
        labels = validate(self.g, dict(self.doc, labels=[base, good, dict(kind="role", text="guess")]))
        before = list(self.g["edges"])
        view = project(self.g, labels)["view"]
        self.assertEqual(len(view["pending"]), 1)
        self.assertFalse(view["roles"])
        self.assertEqual(len(view["virtual"]), 1)
        self.assertEqual(before, self.g["edges"])

    def test_packets_and_local_adapter(self):
        part = packet(self.g, limit=2)
        self.assertEqual(len(part["rows"]), 2)
        self.assertNotIn("files", part)
        with self.assertRaises(ValueError):
            packet(self.g, limit=33)
        adapter = self.root / "response.py"
        adapter.write_text("""import json,sys
p=json.load(sys.stdin)["packet"]
assert len(p["rows"])<=32 and "files" not in p
print(json.dumps(dict(schema="invaria.labels/1",pin=p["pin"],labels=[
 dict(kind="purpose",text="read",refs=[p["description"]["ref"]])])))
""")
        self.assertEqual(
            online_labels(self.g, f'"{sys.executable}" "{adapter}"')["labels"][0]["text"], "read"
        )

    def test_pr_line_ranges_and_missing_sources(self):
        (self.root / "index.py").write_text(
            CODE.replace("self.current = value", "self.current = value + 1").replace(
                "def reset(self)", "def clear(self)"
            )
        )
        (self.root / "other.txt").write_text("unmapped\n")
        head = self.pin()
        self.git("update-ref", "refs/pull/7/head", head)
        with self.assertRaisesRegex(ValueError, "does not match"):
            compare(self.root, self.g, 7, self.base)
        after = prepare(analyze(self.root, head))
        after["repo"] = "example"
        pr = compare(self.root, after, 7, self.base)
        self.assertEqual(pr["head"], head)
        self.assertEqual(pr["mergeBase"], self.base)
        rows = pr["changes"][0]["rows"]
        self.assertEqual({row["why"].split(" · ")[0] for row in rows}, {"新增", "删除", "内部变化"})
        self.assertTrue(all("point" not in r for r in pr["changes"][1]["rows"]))
        self.assertTrue(any(row["peer"] and row["possible"] for row in rows))

    def test_cpp_member_sites_exclude_shadowed_names(self):
        (self.root / "worker.hpp").write_text(
            "class Worker { int generation; public: void run(); void skip(int generation); };"
        )
        (self.root / "worker.cpp").write_text(
            '#include "worker.hpp"\nvoid Worker::run() { ++generation; if (generation > 2) return; }\n'
            "void Worker::skip(int generation) { generation = 8; }"
        )
        g = project(prepare(analyze(self.root, self.pin())))
        field = next(n for n in g["nodes"].values() if n["name"] == "Worker.generation")
        self.assertEqual(field["file"], "worker.hpp")
        sites = [e for e in g["edges"] if e["dst"] == field["id"] and e["kind"] in {"read", "write"}]
        self.assertEqual({e["kind"] for e in sites}, {"read", "write"})
        self.assertEqual({g["nodes"][e["src"]]["name"] for e in sites}, {"Worker.run"})
        self.assertEqual({e["mode"] for e in sites}, {"candidate"})

    def test_unknown_mutator_is_never_a_confirmed_writer(self):
        (self.root / "cache.py").write_text(
            "class Cache:\n    def clear(self):\n        self.pending.clear()\n"
        )
        g = project(prepare(analyze(self.root, self.pin())))
        entry = next(i for i, n in g["nodes"].items() if n["name"] == "Cache.pending")
        sites = g["access"][entry]
        self.assertEqual(len(sites["unknown"]), 1)
        self.assertFalse(any(e["kind"] == "write" and e["id"] in sites["direct"] for e in g["edges"]))

    def test_build_and_language_boundaries(self):
        (self.root / "CMakeLists.txt").write_text(
            "add_executable(gui WIN32 host.cpp)\nadd_library(lib STATIC IMPORTED)\n"
            "target_link_libraries(gui PRIVATE lib)\nadd_executable(t tests.cpp)\nadd_test(NAME unit COMMAND t)\n"
        )
        (self.root / "host.cpp").write_text(
            'extern "C" int run();\nint main() {return run();}\nint foo() {return unrelated();}'
        )
        (self.root / "tests.cpp").write_text("int main(){return 0;}")
        (self.root / "lib.rs").write_text(
            '#[unsafe(no_mangle)]\npub extern "C" fn run()->i32{0}\nfn unrelated(){}'
        )
        (self.root / "Cargo.toml").write_text('[package]\nname="lib"\n[lib]\ncrate-type=["staticlib"]')
        g = analyze(self.root, self.pin())
        self.assertEqual(
            {n["role"] for n in g["nodes"].values() if n["kind"] == "entry" and n["file"].endswith(".cpp")},
            {"test", "executable"},
        )
        self.assertTrue(any(n.get("role") == "staticlib" for n in g["nodes"].values()))
        self.assertEqual([r["symbol"] for r in g["edges"] if r.get("binding") == "ffi"], ["run"])
        self.assertTrue(all(e["mode"] == "build" for e in g["edges"] if e["kind"] == "links"))
        self.assertTrue(all(e["dst"] is None for e in g["edges"] if e.get("symbol") == "unrelated"))


if __name__ == "__main__":
    unittest.main()
