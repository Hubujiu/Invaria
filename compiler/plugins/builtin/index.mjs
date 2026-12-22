import { pinvoke, cgo, jdbc, goSql, rusqlite, cSqlite } from './frameworks/native.mjs'
import { native } from './languages/native.mjs'
import * as ecma from './languages/ecmascript/index.mjs'
import * as python from './languages/python/index.mjs'
import * as sqlLanguage from './languages/sql.mjs'
import { source, abi, sql } from './linkers/domains.mjs'
import { node, py, knex, drizzle, kysely, unbound } from './frameworks/sql-clients.mjs'
import { django, sqlalchemy, ctypes } from './frameworks/python.mjs'

// Built-ins use the same manifests, methods and validation as installed plugins.
export const builtin = [...native,ecma,python,sqlLanguage,source,abi,sql,node,py,knex,drizzle,kysely,unbound,django,sqlalchemy,ctypes,pinvoke,cgo,jdbc,goSql,rusqlite,cSqlite]
