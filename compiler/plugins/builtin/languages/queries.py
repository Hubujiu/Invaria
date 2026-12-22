"""Join Tree-sitter query matches to physical anchor positions, never to text guesses."""
from functools import lru_cache
from importlib import import_module

from tree_sitter import Language, Parser, Query, QueryCursor
from graph import Graph
from syntax import parse_tree


@lru_cache(maxsize=64)
def compile_query(profile, source):
    if profile not in ('csharp', 'dart', 'go', 'java', 'kotlin', 'lua', 'php', 'ruby', 'rust', 'scala', 'swift'):
        raise ValueError('Unsupported query grammar')
    package = import_module('tree_sitter_' + ('c_sharp' if profile == 'csharp' else profile))
    language = Language(package.language_php() if profile == 'php' else package.language())
    query = Query(language, source)
    if 'site' not in [query.capture_name(i) for i in range(query.capture_count)]:
        raise ValueError('A query must capture @site')
    return language, query


def parse(data, profile):
    graph = Graph({'input': data.get('source', '')}, 'query')
    matches = {}
    root = None
    for key, pattern in data['queries'].items():
        language, query = compile_query(profile, pattern)
        if 'source' not in data:
            continue
        if root is None:
            root, errors = parse_tree(Parser(language), profile, graph.sources['input'])
            if errors:
                break
        cursor = QueryCursor(query, match_limit=10000)
        sites = set()
        for _, captures in cursor.matches(root):
            for node in captures.get('site', []):
                location = graph.loc('input', node.start_byte)
                sites.add(str(location['line']) + ':' + str(location['column']))
        if cursor.did_exceed_match_limit:
            raise ValueError('Query exceeded match limit')
        matches[key] = sorted(sites)
    return {'matches': matches}
