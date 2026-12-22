"""A message may have a receiver outside the snapshot. Never invent a call."""
import json
import sys


def handle(request):
    if request['method'] == 'probe':
        return {'ok': True}
    if request['method'] != 'link':
        raise ValueError('Unsupported request')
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
    return {'uncertainties': rows}


for line in sys.stdin:
    request = json.loads(line)
    if request.get('protocol') == 3:
        print(json.dumps(handle(request)))
        break
    response = {'jsonrpc': '2.0', 'id': request['id']}
    try:
        response['result'] = handle(request)
    except ValueError as error:
        response['error'] = {'code': -32601, 'message': str(error)}
    print(json.dumps(response), flush=True)
