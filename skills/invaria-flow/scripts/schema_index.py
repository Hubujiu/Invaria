"""Index SQLite or exported Workbench catalogs without loading business rows.

The SQLite path is read-only. Each worker owns a connection and fetches schema
metadata in batches of tables. JSON exports are data, never Python or SQL.
"""

from __future__ import annotations

import argparse
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import tempfile

_FORMAT = b"invaria-schema-v1"
_BATCH = 128
_MAX_JSON = 128 * 1024 * 1024
_WB_COLUMNS = frozenset((
    "invaria_engine", "table_name", "column_name", "column_type", "is_nullable",
    "max_length", "is_primary", "is_unique", "referenced_table", "referenced_column",
))
_LENGTH = re.compile(r"(?:var)?char(?:acter)?(?:\s+varying)?\s*\(\s*(\d+)\s*\)", re.I)
# Don't count CHECK keywords in strings, quoted identifiers or comments.
_SQL_TOKEN = re.compile(
    r"""--[^\n]*|/\*.*?\*/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|(\bcheck\b)""",
    re.I | re.S,
)


def _dump(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()


def _name(value, label="标识符"):
    if not isinstance(value, str) or not value or "\0" in value or len(value) > 4096:
        raise ValueError(f"{label}无效")
    return value


def _distinct(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("JSON 含重复键，无法确定唯一版本")
        result[key] = value
    return result


def _load(path):
    with path.open("rb") as raw:
        header = raw.read(16)
        if header == b"SQLite format 3\0":
            raise ValueError("模型输入必须为实体目录")
        compressed = header.startswith(b"\x1f\x8b")
        raw.seek(0)
        if compressed:
            with gzip.GzipFile(fileobj=raw) as stream:
                data = bytearray()
                while block := stream.read(1024 * 1024):
                    data.extend(block)
                    if len(data) > _MAX_JSON:
                        break
        else:
            if os.fstat(raw.fileno()).st_size > _MAX_JSON:
                raise ValueError("结构输入超过 128 MiB，请分批导出")
            data = raw.read()
    if len(data) > _MAX_JSON:
        raise ValueError("结构输入超过 128 MiB，请分批导出")
    value = json.loads(data, object_pairs_hook=_distinct)
    if not isinstance(value, dict):
        raise ValueError("请提供结构 JSON 对象")
    return value, hashlib.sha256(data).hexdigest()


def _export_digest(path):
    # For JSON files only. Comparing compressed bytes avoids deserializing a
    # large ORM snapshot before a cache hit. Never run this on a SQLite file.
    with path.open("rb") as raw:
        if raw.read(16) == b"SQLite format 3\0":
            raise ValueError("模型输入必须为实体目录")
        raw.seek(0)
        return hashlib.file_digest(raw, "sha256").hexdigest()


def _signature(path):
    stat = path.stat()
    return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns


def _db_signature(path):
    # Never hash the database contents. A replacement or WAL commit in the
    # middle of a scan forces a retry instead of silently mixing revisions.
    states = []
    for item in (path, Path(str(path) + "-wal"), Path(str(path) + "-journal")):
        try:
            states.append(_signature(item))
        except FileNotFoundError:
            states.append(None)
    return tuple(states)


def _db_uri(path, state):
    if state[2] and state[2][2]:
        raise ValueError("检测到回滚日志，请从一致的 SQLite 快照重试")
    if state[1] and state[1][2]:
        if not Path(str(path) + "-shm").is_file():
            raise ValueError("WAL 快照缺少对应的共享内存文件，未使用旧版主库")
        return path.as_uri() + "?mode=ro"
    # No sidecars may be created for a static, checkpointed copy. File
    # identity and the schema cookie are checked again after the workers.
    # Workers share parsed schema pages only on checkpointed immutable copies.
    # Live WAL readers use independent caches and regular SQLite read locks.
    return path.as_uri() + "?mode=ro&immutable=1&cache=shared"


def _sqlite_read(action, *args):
    # Source-only scans and exported JSON do not need a SQLite driver.
    try:
        import sqlite3
    except ImportError as exc:
        raise ValueError("读取 SQLite 文件需要 Python 的 sqlite3 模块，可改用表结构 JSON") from exc
    try:
        return action(*args)
    except sqlite3.Error as exc:
        raise ValueError(f"无法读取 SQLite 表结构：{exc}") from exc


def _connect(uri):
    import sqlite3
    con = sqlite3.connect(uri, timeout=3.0, uri=True)
    try:
        con.execute("PRAGMA query_only=ON")
        con.execute("PRAGMA trusted_schema=OFF")
        con.execute("BEGIN")
    except BaseException:
        con.close()
        raise
    return con


def _catalog(uri):
    import sqlite3
    with closing(_connect(uri)) as db:
        cookie = db.execute("PRAGMA schema_version").fetchone()[0]
        # Only DDL contributes to the hash. Default literals and SQL are
        # deliberately discarded before returning or caching the catalog.
        fingerprint = hashlib.sha256()
        checks = {}
        for kind, name, table, sql in db.execute(
            "SELECT type,name,tbl_name,sql FROM main.sqlite_schema ORDER BY type,name"
        ):
            fingerprint.update(_dump([kind, name, table, sql]))
            if kind == "table" and "check" in (sql or "").lower():
                checks[name] = sum(bool(x[1]) for x in _SQL_TOKEN.finditer(sql or ""))
        tables = {}
        skipped = 0
        if sqlite3.sqlite_version_info < (3, 37, 0):
            raise ValueError("需要 SQLite 3.37+ 的可见性与表类型元数据")
        for schema, name, kind, length, wr, strict in db.execute("PRAGMA main.table_list"):
            if schema != "main" or name.lower().startswith("sqlite_"):
                continue
            if kind != "table":
                skipped += 1
                continue
            tables[name] = (bool(wr), bool(strict), checks.get(name, 0))
    return cookie, fingerprint.hexdigest(), tables, skipped


def _new_table(name):
    return {
        "name": name, "model": None, "models": [], "columns": {}, "primaryKey": [],
        "uniqueGroups": [], "foreignKeys": [], "referencedBy": [], "indexes": [],
        "constraints": [], "modelRelations": [],
    }


def _new_column(name, kind, ordinal, nullable, primary, unique, length=None):
    match = _LENGTH.fullmatch(kind.strip())
    return {
        "name": name, "type": kind, "ordinal": ordinal, "nullable": nullable,
        "primaryKey": primary, "unique": unique, "maxLength": length,
        "declaredLength": int(match[1]) if match else length, "references": None,
        "referencedBy": [], "modelFields": [],
    }


def _sqlite_group(uri, cookie, details, names):
    import sqlite3
    group = {}
    with closing(_connect(uri)) as db:
        if db.execute("PRAGMA schema_version").fetchone()[0] != cookie:
            raise ValueError("SQLite 结构版本变化，不能合并不同快照")
        try:
            grouped = db.execute("SELECT json_valid('[]')").fetchone()[0] == 1
        except sqlite3.OperationalError:
            grouped = False

        def read(fields, relation, batch):
            prefix = "WITH selected(t) AS (VALUES " + ",".join(["(?)"] * len(batch)) + ") "
            # sqlite3 releases the GIL when stepping each result row. Returning
            # one JSON block per batch avoids a GIL handoff per column/index.
            if grouped:
                sql = prefix + "SELECT json_group_array(json_array(" + fields + ")) " + relation
                return json.loads(db.execute(sql, batch).fetchone()[0])
            return db.execute(prefix + "SELECT " + fields + " " + relation, batch)

        for start in range(0, len(names), _BATCH):
            batch = names[start:start + _BATCH]
            # SQL identifiers are never interpolated. A table name (including
            # quotes, spaces and punctuation) is a bound *value* to PRAGMA.
            columns = defaultdict(list)
            indexes = defaultdict(dict)
            keys = defaultdict(dict)
            for row in read('t,c.cid,c.name,c.type,c."notnull",c.pk,c.hidden,c.dflt_value IS NOT NULL',
                            "FROM selected CROSS JOIN pragma_table_xinfo(t,'main') c", batch):
                columns[row[0]].append(row[1:])
            for table, name, unique, origin, partial, seq, cid, column in read(
                't,i.name,i."unique",i.origin,i.partial,k.seqno,k.cid,k.name',
                """FROM selected CROSS JOIN pragma_index_list(t,'main') i
                CROSS JOIN pragma_index_xinfo(i.name,'main') k WHERE k."key"=1""", batch):
                index = indexes[table].setdefault(name, {
                    "name": name, "origin": origin, "unique": bool(unique),
                    "partial": bool(partial), "columns": [], "expression": False,
                })
                index["columns"].append((seq, column))
                if cid < 0:
                    index["expression"] = True
            for table, fid, seq, dest, src_col, dst_col, update, delete in read(
                't,f.id,f.seq,f."table",f."from",f."to",f.on_update,f.on_delete',
                "FROM selected CROSS JOIN pragma_foreign_key_list(t,'main') f", batch):
                key = keys[table].setdefault(fid, {
                    "table": dest, "pairs": [], "onUpdate": update, "onDelete": delete,
                })
                key["pairs"].append((seq, src_col, dst_col))

            for name in batch:
                table = group[name] = _new_table(name)
                wr, strict, checks = details[name]
                table.update(withoutRowid=wr, strict=strict)
                if checks:
                    table["constraints"].append({"kind": "check", "count": checks})
                pk_index = False
                for index in sorted(indexes[name].values(), key=lambda v: v["name"]):
                    index["columns"] = [col for _, col in sorted(index["columns"])]
                    table["indexes"].append(index)
                    if index["origin"] == "pk":
                        pk_index = True
                    elif index["unique"] and not index["partial"] and not index["expression"]:
                        table["uniqueGroups"].append(index["columns"])
                if not columns[name]:
                    raise ValueError("SQLite 目录中缺失普通表的列信息")
                primary = []
                for cid, col, kind, required, keypos, hidden, has_default in sorted(columns[name]):
                    if keypos:
                        primary.append((keypos, col))
                    # SQLite permits NULL in non-INTEGER primary keys on
                    # ordinary rowid tables unless explicitly constrained.
                    nonnull = required or keypos and (
                        wr or strict or kind.upper() == "INTEGER" and not pk_index
                    )
                    field = _new_column(col, kind or "untyped", cid + 1, not nonnull, bool(keypos), False)
                    field.update(hasDefault=bool(has_default), generated={2: "virtual", 3: "stored"}.get(hidden))
                    table["columns"][col] = field
                table["primaryKey"] = [col for _, col in sorted(primary)]
                for unique in [table["primaryKey"], *table["uniqueGroups"]]:
                    if len(unique) == 1:
                        table["columns"][unique[0]]["unique"] = True
                for key in keys[name].values():
                    pairs = sorted(key.pop("pairs"))
                    key["columns"] = [x[1] for x in pairs]
                    key["targetColumns"] = [x[2] for x in pairs]
                    table["foreignKeys"].append(key)
    return group


def _flag(value):
    if value is None:
        return None
    if type(value) in (int, bool) and value in (0, 1):
        return bool(value)
    if value in ("0", "1"):
        return value == "1"
    raise ValueError("列约束必须为布尔标志或空值")


def _engine(value):
    name = _name(value, "数据库类型").lower().split(" ", 1)[0]
    if name in ("postgres", "postgresql"):
        return "postgres"
    if name in ("sqlite", "mysql"):
        return name
    raise ValueError("未知的数据库类型")


def _export_catalog(payload):
    if payload.get("truncated", False) is not False:
        raise ValueError("数据库目录已截断")
    views = payload.get("tables")
    if views is None:
        rows = payload.get("rows")
        if not isinstance(rows, list) or not rows or not isinstance(rows[0], dict):
            raise ValueError("请选择非空的 Workbench 单表结构查询结果")
        views = {_name(rows[0].get("table_name")): payload}
    if not isinstance(views, dict) or not views:
        raise ValueError("缺少数据表目录")
    engines = set()
    pins = set()
    queries = set()
    for part in [payload, *views.values()]:
        if not isinstance(part, dict):
            raise ValueError("无效的数据表元信息")
        if "pin" in part:
            pins.add(_name(part["pin"], "快照标识"))
        if "queryHash" in part:
            queries.add(_name(part["queryHash"], "查询版本"))
        if "engine" in part:
            engines.add(_engine(part["engine"]))
    if len(pins) > 1 or len(queries) > 1:
        raise ValueError("目录混入不同的快照或查询版本")
    for name, part in views.items():
        _name(name, "表名")
        if part.get("truncated") is not False:
            raise ValueError("结构已截断或缺少完整性标志")
        keys, rows = part.get("columns"), part.get("rows")
        if not isinstance(keys, list) or not all(isinstance(k, str) for k in keys) or sorted(keys) != sorted(_WB_COLUMNS):
            raise ValueError("请导入专用元数据查询结果，不接受业务查询或项目配置")
        if not isinstance(rows, list) or not rows or not isinstance(rows[0], dict):
            raise ValueError("结构中存在没有可见列的表")
        limit = part.get("limit", 1000)
        if type(limit) is not int or len(rows) > min(1000, limit):
            raise ValueError("单表字段超出查询预览上限")
        engines.add(_engine(rows[0].get("invaria_engine")))
    if len(engines) != 1:
        raise ValueError("目录混入不同数据库类型")
    return views, engines.pop(), next(iter(pins), None)


def _export_group(views, engine, names):
    result = {}
    for name in names:
        table = result[name] = _new_table(name)
        for ordinal, row in enumerate(views[name]["rows"], 1):
            if not isinstance(row, dict) or row.keys() != _WB_COLUMNS:
                raise ValueError("导出列包含未知或缺失的元数据字段")
            if row["table_name"] != name or _engine(row["invaria_engine"]) != engine:
                raise ValueError("同表列的数据库或表名不一致")
            col = _name(row["column_name"], "字段名")
            if col in table["columns"]:
                raise ValueError("同一张表中出现重复列名")
            length = row["max_length"]
            if isinstance(length, str) and re.fullmatch("[0-9]{1,10}", length):
                length = int(length)
            if length is not None and (type(length) is not int or not 0 <= length < 2**53):
                raise ValueError("无效的字段长度")
            primary = _flag(row["is_primary"])
            unique = _flag(row["is_unique"])
            table["columns"][col] = _new_column(
                col, _name(row["column_type"], "列类型"), ordinal, _flag(row["is_nullable"]),
                primary, unique, None if engine == "sqlite" else length,
            )
            if primary:
                table["primaryKey"].append(col)
            elif unique:
                table["uniqueGroups"].append([col])
            target, dest = row["referenced_table"], row["referenced_column"]
            if target is not None or dest is not None:
                table["foreignKeys"].append({
                    "table": _name(target, "目标表名"), "columns": [col],
                    "targetColumns": [_name(dest, "目标列名")],
                })
    return result


def _schedule(names, jobs, analyze_group, *arguments):
    ordered = sorted(names)
    if not ordered:
        return {}
    count = min(jobs, len(ordered))
    groups = [ordered[i::count] for i in range(count)]
    if count == 1:
        return analyze_group(*arguments, groups[0])
    # At most jobs tasks, never a future per column or an unbounded queue.
    with ThreadPoolExecutor(max_workers=count, thread_name_prefix="schema") as workers:
        futures = [workers.submit(analyze_group, *arguments, group) for group in groups]
        merged = {}
        for future in futures:
            merged.update(future.result())
    return {name: merged[name] for name in ordered}


def _link_keys(tables, engine):
    # A foreign key may omit the referenced column list (the parent's PK),
    # and SQLite stores the spelling used in the REFERENCES clause.
    def folded(key):
        return key.translate(_ASCII_LOWER) if engine == "sqlite" else key

    by_name = {folded(name): name for name in tables}
    names = {name: {folded(c): c for c in table["columns"]} for name, table in tables.items()}
    unlinked = 0
    for origin, table in tables.items():
        pk = table["primaryKey"]
        if pk:
            table["constraints"].append({"kind": "primaryKey", "columns": pk})
        table["uniqueGroups"].sort()
        for cols in table["uniqueGroups"]:
            table["constraints"].append({"kind": "unique", "columns": cols})
        table["foreignKeys"].sort(key=_dump)
        multiple = set()
        for key in table["foreignKeys"]:
            dest = key["table"] = by_name.get(folded(key["table"]), key["table"])
            parent = tables.get(dest)
            cols = key["columns"] = [names[origin].get(folded(c), c) for c in key["columns"]]
            targets = key["targetColumns"]
            if parent:
                if all(c is None for c in targets) and len(parent["primaryKey"]) == len(cols):
                    targets = key["targetColumns"] = parent["primaryKey"].copy()
                else:
                    targets = key["targetColumns"] = [names[dest].get(folded(c), c) if c else None for c in targets]
                parent["referencedBy"].append({"table": origin, "columns": cols, "targetColumns": targets})
            if not parent or any(c not in parent["columns"] for c in targets):
                unlinked += 1
            table["constraints"].append({"kind": "foreignKey", **key})
            for src, target in zip(cols, targets, strict=True):
                if src not in table["columns"]:
                    raise ValueError("外键引用了未知本地列")
                field = table["columns"][src]
                if field["references"] or src in multiple:
                    multiple.add(src)
                    field["references"] = None  # all alternatives remain on table.foreignKeys
                else:
                    field["references"] = {"table": dest, "column": target}
                if parent and target in parent["columns"]:
                    parent["columns"][target]["referencedBy"].append({"table": origin, "column": src})
    return unlinked


_ASCII_LOWER = str.maketrans("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz")


def _link_models(tables, metadata, warnings):
    if metadata is None:
        return
    classes = metadata.get("classes", {})
    entities = metadata.get("entities")
    if not isinstance(classes, dict) or not isinstance(entities, dict) or not entities:
        raise ValueError("缺少有效的实体目录")
    missing_models = missing_fields = 0
    for name in sorted(entities):
        _name(name, "实体名")
        model = entities[name]
        if not isinstance(model, dict) or not isinstance(model.get("fields"), list):
            raise ValueError("实体字段列表无效")
        if model.get("truncated", False) is not False:
            raise ValueError("实体字段列表已截断")
        if "pin" in model and model["pin"] != metadata.get("pin"):
            raise ValueError("实体目录混入不同版本")
        table = tables.get(_name(model.get("table"), "模型表名"))
        if table is None:
            missing_models += 1
            continue
        table["models"].append(name)
        table["model"] = name if len(table["models"]) == 1 else None
        for field in model["fields"]:
            if not isinstance(field, dict):
                raise ValueError("字段定义无效")
            key = _name(field.get("name"), "实体属性")
            if field.get("relation") == "many":
                relation = {"model": name, "field": key}
                for attr in ("through", "targetTable"):
                    if field.get(attr):
                        relation[attr] = _name(field[attr], attr)
                table["modelRelations"].append(relation)
                continue
            column = table["columns"].get(_name(field.get("column"), "模型列名"))
            if not column:
                missing_fields += 1
                continue
            owner = _name(field.get("owner") or name)
            link = {"model": name, "field": key, "owner": owner}
            source = classes.get(owner, {})
            if isinstance(source, dict) and source.get("file"):
                link["file"] = _name(source["file"], "源码位置")
            # No default/example values, validator payloads, choices, code or
            # connection settings are copied from a supplied catalog.
            for attr in ("line", "max", "digits", "scale"):
                if type(field.get(attr)) is int:
                    link[attr] = field[attr]
            for attr in ("kind", "db"):
                if field.get(attr):
                    link[attr] = _name(field[attr], attr)
            for attr in ("null", "blank", "primary", "unique", "dbConstraint"):
                if isinstance(field.get(attr), bool):
                    link[attr] = field[attr]
            column["modelFields"].append(link)
    if missing_models:
        warnings.append(f"{missing_models} 个实体的表未出现在当前结构中。")
    if missing_fields:
        warnings.append(f"{missing_fields} 个模型列未在对应的表中找到。")


def _cache_read(folder, key):
    if folder is None:
        return None
    path = Path(folder) / ("schema-" + key + ".cache")
    try:
        with path.open("rb") as stream:
            if os.fstat(stream.fileno()).st_size > _MAX_JSON + 65:
                return None
            token = stream.read(65)
            body = stream.read()
        if len(body) > _MAX_JSON or token != hashlib.sha256(key.encode() + body).hexdigest().encode() + b"\n":
            return None
        value = json.loads(body)
        return value if isinstance(value, dict) else None
    except (OSError, ValueError):
        return None


def _cache_write(folder, key, result):
    if folder is None:
        return
    folder = Path(folder)
    folder.mkdir(parents=True, exist_ok=True)
    body = json.dumps(result, ensure_ascii=False, separators=(",", ":")).encode()
    if len(body) > _MAX_JSON:
        return
    # Atomic publication: readers can run while another worker builds the
    # same revision. The cache is plain JSON, never pickle or executable code.
    tmp = tempfile.NamedTemporaryFile(dir=folder, prefix=".schema-", delete=False)
    try:
        with tmp:
            tmp.write(hashlib.sha256(key.encode() + body).hexdigest().encode() + b"\n")
            tmp.write(body)
        os.replace(tmp.name, folder / ("schema-" + key + ".cache"))
    finally:
        Path(tmp.name).unlink(missing_ok=True)


def analyze_schema(source, *, orm=None, jobs=4, cache=None):
    """Return a deterministic catalog; jobs and timing do not change its data."""
    if type(jobs) is not int or not 1 <= jobs <= 32:
        raise ValueError("jobs 必须是 1 到 32 的整数")
    path = Path(source).resolve(strict=True)
    if not path.is_file():
        raise ValueError("需要 SQLite 文件或结构 JSON")
    initial = _signature(path)
    with path.open("rb") as stream:
        sqlite = stream.read(16) == b"SQLite format 3\0"
    model_path = Path(orm).resolve(strict=True) if orm is not None else None
    model_state = _signature(model_path) if model_path else None
    if sqlite:
        db_state = _db_signature(path)
        uri = _db_uri(path, db_state)
        cookie, fingerprint, details, skipped = _sqlite_read(_catalog, uri)

    def stable():
        if _signature(path) != initial or (model_path and _signature(model_path) != model_state):
            raise ValueError("输入在分析期间发生变化，请重新读取同一版本")
        if sqlite and _db_signature(path) != db_state:
            raise ValueError("SQLite 或 WAL 在分析期间发生变化，请重新读取同一版本")

    cache_key = ""
    if cache is not None:
        source_hash = fingerprint if sqlite else _export_digest(path)
        model_hash = _export_digest(model_path) if model_path else "-"
        cache_key = hashlib.sha256(_FORMAT + _dump([sqlite, source_hash, model_hash])).hexdigest()
        cached = _cache_read(cache, cache_key)
        if cached is not None:
            stable()
            return cached
    metadata = _load(model_path)[0] if model_path else None
    if metadata is not None and metadata.get("truncated", False) is not False:
        raise ValueError("实体目录已截断")
    orm_pin = metadata.get("pin") if metadata else None
    if orm_pin is not None:
        _name(orm_pin, "模型版本")
    warnings = []
    if sqlite:
        pin, engine = None, "sqlite"
        if skipped:
            warnings.append(f"已跳过 {skipped} 个视图、虚拟表或影子表。")
        if any(item[2] for item in details.values()):
            warnings.append("CHECK 仅统计声明次数，不导出表达式和字面量。")
        tables = _sqlite_read(_schedule, details, jobs, _sqlite_group, uri, cookie, details)
    else:
        source_json, fingerprint = _load(path)
        views, engine, pin = _export_catalog(source_json)
        if pin and orm_pin and pin != orm_pin:
            raise ValueError("实体目录和数据库结构的版本不同")
        warnings.append("导出目录只有列级信息，无法重建复合索引、条件或外键分组。")
        tables = _schedule(views, jobs, _export_group, views, engine)
    if metadata is not None and not (pin and orm_pin):
        warnings.append("缺少可比对的共同版本，实体仅按表名和列名关联。")
    unresolved = _link_keys(tables, engine)
    if unresolved:
        warnings.append(f"{unresolved} 个外键未在当前目录中找到完整目标。")
    _link_models(tables, metadata, warnings)
    stats = {
        "tables": len(tables),
        "columns": sum(len(t["columns"]) for t in tables.values()),
        "foreignKeys": sum(len(t["foreignKeys"]) for t in tables.values()),
        "unresolvedForeignKeys": unresolved,
        "indexes": sum(len(t["indexes"]) for t in tables.values()) if sqlite else None,
        "models": sum(len(t["models"]) for t in tables.values()),
        "linkedTables": sum(bool(t["models"]) for t in tables.values()),
        "linkedColumns": sum(bool(c["modelFields"]) for t in tables.values() for c in t["columns"].values()),
    }
    result = {
        "engine": engine, "pin": pin, "ormPin": orm_pin, "schemaHash": fingerprint,
        "tables": tables, "stats": stats, "warnings": warnings,
    }
    stable()
    _cache_write(cache, cache_key, result)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("--orm", type=Path)
    parser.add_argument("--jobs", type=int, default=4)
    parser.add_argument("--cache", type=Path, metavar="DIR")
    parser.add_argument("--output", type=Path, metavar="JSON")
    args = parser.parse_args()
    try:
        if args.output:
            for source in (args.source, args.orm):
                if source and (args.output.resolve() == source.resolve()
                               or args.output.exists() and args.output.samefile(source)):
                    raise ValueError("输出文件不能覆盖输入")
        result = analyze_schema(args.source, orm=args.orm, jobs=args.jobs, cache=args.cache)
        data = _dump(result) + b"\n"
        if args.output:
            args.output.write_bytes(data)
        else:
            sys.stdout.buffer.write(data)
    except (ValueError, OSError, EOFError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
