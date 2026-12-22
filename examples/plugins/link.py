"""A message may have a receiver outside the snapshot. Never invent a call."""
import json
import sys

request = json.load(sys.stdin)
if request['method'] == 'probe':
    print(json.dumps({'ok': request['protocol'] == 3}))
elif request['method'] == 'link':
    rows = []
    for consumer in request['params']['consumers']:
        rows.append({
            'kind': 'ambiguous-link',
            'site': {k: consumer[k] for k in ('file', 'line', 'column')},
            'enclosing': consumer['from'],
            'reason': {'code': 'NO_RECEIVER', 'summary': 'No receiver declared for '+consumer['key']},
            'subject': {'kind': 'resource', 'effectBound': 'may-write'},
            'evidence': {'candidates': [], 'candidateSetClosed': False}
        })
    print(json.dumps({'uncertainties': rows}))
else:
    print(json.dumps({'error': {'message': 'Unsupported request'}}))
