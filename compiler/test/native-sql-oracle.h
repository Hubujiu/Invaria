// Harness for the two reviewed C API suites. Tests only. The auto-extension
// adds an execution hook to every new connection made by the fixture.
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include <sqlite3.h>

static const char *operation = "", *row_event = "";
static int writes = 0, changes = 0, reserved = 0;

static int trace_statement(unsigned type, void *arg, void *event, void *unused) {
    assert(type == SQLITE_TRACE_STMT);
    sqlite3_stmt *stmt = (sqlite3_stmt *)event;
    const char *sql = sqlite3_sql(stmt);
    if (!sqlite3_stmt_readonly(stmt)) {
        // BEGIN IMMEDIATE takes the writer lock before any row operation.
        if (!strcmp(sql,"BEGIN IMMEDIATE;")) { ++reserved; return 0; }
        if (!strncmp(sql,"UPDATE ",7)) operation="UPDATE";
        else if (!strncmp(sql,"INSERT ",7)) operation="INSERT";
        else if (!strncmp(sql,"DELETE ",7)) operation="DELETE";
        else { fprintf(stderr,"Unexpected SQL statement %s\n",sql); assert(0); }
        ++writes;
    }
    return 0;
}

static void update_event(void *arg,int code,const char *db,const char *table,sqlite3_int64 rowid) {
    assert(!strcmp(db,"main") && !strcmp(table,"warehouse_stock"));
    assert(code==SQLITE_INSERT || code==SQLITE_UPDATE || code==SQLITE_DELETE);
    row_event=code==SQLITE_UPDATE?"UPDATE":code==SQLITE_INSERT?"INSERT":"DELETE";
    ++changes;
}

static int install(sqlite3 *db,char **error,const sqlite3_api_routines *api) {
    sqlite3_update_hook(db,update_event,NULL);
    return sqlite3_trace_v2(db,SQLITE_TRACE_STMT,trace_statement,NULL);
}

static void test_case(sqlite3 *base,const char *id,void (*probe)(const char *,const char *)) {
    assert(sqlite3_exec(base,"DELETE FROM warehouse_stock; INSERT INTO warehouse_stock VALUES ('tea',12)",
        NULL,NULL,NULL)==SQLITE_OK);
    operation=""; row_event=""; changes=0; writes=0; reserved=0;
    probe("UPDATE warehouse_stock SET quantity=0 WHERE sku='tea'","warehouse.db");
    assert(changes<=1 && writes<=1);
    if (changes) assert(!strcmp(row_event,operation));
    sqlite3_stmt *query=NULL;
    assert(sqlite3_prepare_v2(base,"SELECT quantity FROM warehouse_stock WHERE sku='tea'",-1,&query,NULL)==SQLITE_OK);
    int code=sqlite3_step(query);
    assert(code==SQLITE_ROW || code==SQLITE_DONE);
    printf("%s\t%s\t%s\t%d\t%s\n",id,operation,row_event,reserved,code==SQLITE_DONE?"null":(const char *)sqlite3_column_text(query,0));
    assert(sqlite3_finalize(query)==SQLITE_OK);
}
