"""Exercise the Git audit directly, without relying on outer manifest checksums."""
from collections import Counter
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from git_history import audit

ROOT = Path(__file__).resolve().parents[2]
CONFIGS = json.loads((ROOT / 'compiler/test/histories.json').read_bytes())


class HistoryTest(unittest.TestCase):
    def mutate(self, project, case, path, replacement, expected):
        spec = CONFIGS[project]
        src = ROOT / 'output' / spec['folder']
        report = src / (spec.get('prefix', '') + case)
        bundle = src / spec['bundle']
        audit(project, spec, bundle, {case: report}, Counter())
        model = json.loads((report / 'model.json').read_bytes())
        item = model
        for key in path[:-1]:
            item = item[key]
        self.assertNotEqual(item[path[-1]], replacement)
        item[path[-1]] = replacement
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp)
            (folder / 'model.json').write_text(json.dumps(model))
            with self.assertRaisesRegex(ValueError, expected):
                audit(project, spec, bundle, {case: folder}, Counter())

    def test_base(self):
        self.mutate('contracts', 'retry', ['pr', 'base'], '0' * 40, 'PR commits')

    def test_snapshot(self):
        self.mutate('contracts', 'retry', ['sources', 'src/inventory/index.ts'], '', 'source bytes')

    def test_diff(self):
        self.mutate('contracts', 'retry', ['pr', 'patches', 0, 'hunks', 0, 'newStart'], 99, 'new hunk start')

    def test_tests(self):
        self.mutate('contracts', 'test_edit', ['pr', 'policy', 'tests'], [], 'changed files')

    def test_approval(self):
        self.mutate('contracts', 'relaxed', ['pr', 'policy', 'requiresApproval'], False, 'approval')

    def test_build(self):
        self.mutate('variants', 'fast', ['variants', 0, 'verificationInputs', 'variant'], 'default',
                    'verification inputs')

    def test_balance(self):
        self.mutate('variants', 'fast', ['variants', 0, 'contracts', 0, 'verification', 'measurements', 1, 1],
                    9, 'receipt observations')

    def test_position(self):
        self.mutate('contracts', 'catalog_write', ['diagnostics', 0, 'line'], 9999, 'file or lines')


if __name__ == '__main__':
    unittest.main(verbosity=2)
