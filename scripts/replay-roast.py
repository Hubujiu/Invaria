"""Check the frozen coffee example. Only --replay runs its Graphene schemas."""
import argparse
import hashlib
import json
from pathlib import Path
import sys
import tempfile

EXAMPLE = Path(__file__).resolve().parents[1] / 'examples' / 'rough-graphql'
RECORD_SHA256 = '67e1a2af5aa05d37b57b743c2b6e41e227bb303f5c72189bff745ea99a877ad3'


def checked(name, digest):
    content = (EXAMPLE / name).read_bytes()
    if hashlib.sha256(content).hexdigest() != digest:
        raise SystemExit(f'Unexpected bytes in {name}')
    return content


def replay(record, root):
    from importlib.metadata import version
    for package in ('graphene', 'graphql-core'):
        if version(package) != record['versions'][package]:
            raise SystemExit(f"Expected {package}=={record['versions'][package]}")
    sys.path.insert(0, str(root))
    from roastery import service
    from roastery.archive import schema as archive
    schemas = {'retail': service, 'archive': archive}

    def profile(frame, event, arg):
        code = frame.f_code
        if event == 'call' and code.co_filename.startswith(str(root)):
            file = Path(code.co_filename).relative_to(root).as_posix()
            calls.append({'target': file + '::' + code.co_qualname, 'firstLine': code.co_firstlineno})

    for request in record['requests']:
        calls = []
        previous = sys.getprofile()
        sys.setprofile(profile)
        try:
            result = schemas[request['schema']].execute(request['text'])
        finally:
            sys.setprofile(previous)
        errors = [str(e).splitlines()[0] for e in result.errors or ()]
        actual = {**request, 'data': result.data, 'errors': errors, 'calls': calls}
        if json.dumps(actual, sort_keys=True) != json.dumps(request, sort_keys=True):
            raise SystemExit(f'Unexpected replay result {actual!r}')
    print(f"Matched {len(record['requests'])} Graphene requests including expected rejections.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--replay', action='store_true', help='Run only the pinned schemas in isolated Python.')
    args = parser.parse_args()
    record = json.loads(checked('observations.json', RECORD_SHA256))
    contents = {name: checked(name, sha) for name, sha in record['pins'].items()}
    print(f'Verified receipt and {len(contents)} source hashes.')
    if args.replay:
        if not sys.flags.isolated:
            parser.error('Use python -I -B scripts/replay-roast.py --replay')
        # Only copy the already checked bytes. Never import urls.py or the working directory.
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name, content in contents.items():
                if name.startswith('roastery/'):
                    path = root / name
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_bytes(content)
            replay(record, root)


if __name__ == '__main__':
    main()
