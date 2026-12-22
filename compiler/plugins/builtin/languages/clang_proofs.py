"""Source evidence from the pinned libclang C API. No preprocessing in Python."""

from ctypes import POINTER, Structure, c_int, c_uint
import posixpath

import clang.cindex as c
from graph import structural_digest

K = c.CursorKind
lib = c.conf.lib


def bind(name, args, result):
    fn = getattr(lib, 'clang_' + name)
    fn.argtypes, fn.restype = args, result
    return fn


class Ranges(Structure):
    _fields_ = [('count', c_uint), ('ranges', POINTER(c.SourceRange))]


skips = bind('getAllSkippedRanges', [c.TranslationUnit], POINTER(Ranges))
free_ranges = bind('disposeSourceRangeList', [POINTER(Ranges)], None)
dynamic = bind('Cursor_isDynamicCall', [c.Cursor], c_int)

def file_of(loc):
    return posixpath.normpath(loc.file.name).removeprefix('/project/') if loc.file else ''


def spelling_token(n):
    # A single location follows the spelling location of this specific
    # token, even for a macro-expanded linkage specifier in a header.
    extent = c.SourceRange.from_locations(n.location, n.location)
    return next(n.translation_unit.get_tokens(extent=extent), None)


def preprocessing(g, tu, roots):
    macros, expansions, definitions = {}, {}, {}
    for n in roots:
        if n.kind != K.MACRO_INSTANTIATION:
            continue
        source = file_of(n.location)
        if source not in g.sources:
            continue
        definition = n.referenced
        info = dict(kind='macro', detail=n.spelling)
        if definition:
            file = file_of(definition.location)
            if file in g.sources:
                info['origin'] = g.loc(file, definition.location.offset, definition.extent.end.offset)
            # An expanded integer literal has no cursor spelling in
            # libclang. Include the referenced definition's token spellings.
            key = file, definition.location.offset, definition.spelling
            if key not in definitions:
                definitions[key] = structural_digest(t.spelling.encode() for t in definition.get_tokens()
                                                     if t.kind != c.TokenKind.COMMENT).encode()
            expansions[source, n.location.offset] = definitions[key]
            info["expansionDigest"] = definitions[key].decode()
        if n.spelling == '__LINE__':
            expansions[source, n.location.offset] = str(n.location.line).encode()
        macros[source, n.location.offset] = info
    # These are the ranges *reported by Clang* per translation unit, not
    # a claim that the enclosed lines contain code or are never executed.
    ranges = skips(tu)
    if ranges:
        try:
            unit = posixpath.normpath(tu.spelling).removeprefix('/project/')
            for i in range(ranges.contents.count):
                r = ranges.contents.ranges[i]
                file = file_of(r.start)
                if file in g.sources and file_of(r.end) == file:
                    g.data.setdefault('skipped', [])
                    g.add('skipped', g.loc(file, r.start.offset, r.end.offset), unit=unit)
        finally:
            free_ranges(ranges)
    return macros, expansions


def annotate(macros, g, where, n):
    info = macros.get((where['file'], n.location.offset))
    if not info:
        return where
    proof = dict(info)
    # A pasted token can live in a scratch buffer. Never invent a file or
    # infer intermediate expansion steps from the macro's name.
    token = spelling_token(n)
    if token:
        file = file_of(token.location)
        if file in g.sources and (file, token.location.offset) != (where['file'], n.location.offset):
            proof['spelling'] = g.loc(file, token.location.offset)
    return dict(where, proof=proof)
