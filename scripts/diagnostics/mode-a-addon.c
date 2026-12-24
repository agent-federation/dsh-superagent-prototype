/*
 * Mode A (`instrumented-binding`) native SQLite instrumentation for the
 * diagnostics executor.
 *
 * The addon exposes a small, synchronous, host-owned low-level API around one
 * read-only SQLite connection. Every request opens the database with
 * SQLITE_OPEN_READONLY, forces `PRAGMA query_only = ON`, starts one deferred
 * read transaction (a single read snapshot shared by all steps) and installs a
 * SQLite progress handler that runs every 1,000 VDBE opcodes.
 *
 * The progress handler counts executed SQLite VM instructions in 1,000-opcode
 * increments, checks the shared monotonic wall-clock deadline and the shared
 * VM-opcode budget, and returns non-zero (which makes SQLite interrupt the
 * current statement with SQLITE_INTERRUPT) as soon as either bound is reached.
 * `SQLITE_LIMIT_VDBE_OP` / `database.limits.vdbeOp` is intentionally never
 * used: it bounds the size of a compiled VDBE program, not executed
 * instructions, and is therefore not an execution cap.
 *
 * This file is compiled as a Node-API addon against the Node headers and the
 * system SQLite runtime; see scripts/diagnostics/build-mode-a.sh.
 */

#define _POSIX_C_SOURCE 200809L

#include <node_api.h>
#include <limits.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "sqlite3-min.h"

#define MODE_A_PROGRESS_INTERVAL 1000

typedef struct DbState DbState;
typedef struct StmtState StmtState;

struct StmtState {
  DbState *db;
  sqlite3_stmt *stmt;
  int finalized;
  StmtState *next;
  StmtState *prev;
};

struct DbState {
  sqlite3 *db;
  int closed;
  int refs;
  int64_t vm_op_budget;
  int64_t vm_ops_used;
  int progress_interval;
  int vm_cap_hit;
  int wall_cap_hit;
  int aborted;
  int64_t start_ns;
  int64_t wall_budget_ns;
  int64_t end_ns;
  StmtState *stmts;
};

static int64_t monotonic_ns(void) {
  struct timespec ts;
  ts.tv_sec = 0;
  ts.tv_nsec = 0;
  if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
  return (int64_t)ts.tv_sec * 1000000000LL + (int64_t)ts.tv_nsec;
}

/* ---------- N-API helpers ---------- */

static napi_value throw_sqlite(napi_env env, int code, const char *message) {
  napi_value js_message = NULL;
  napi_value error = NULL;
  napi_value js_code = NULL;
  const char *text = (message != NULL && message[0] != '\0') ? message : "SQLite error";
  if (napi_create_string_utf8(env, text, NAPI_AUTO_LENGTH, &js_message) == napi_ok &&
      napi_create_error(env, NULL, js_message, &error) == napi_ok) {
    if (napi_create_int32(env, code, &js_code) == napi_ok) {
      napi_set_named_property(env, error, "sqliteCode", js_code);
    }
    napi_throw(env, error);
  }
  return NULL;
}

static napi_value throw_type(napi_env env, const char *message) {
  napi_throw_type_error(env, NULL, message);
  return NULL;
}

static char *copy_string(napi_env env, napi_value value) {
  size_t length = 0;
  char *buffer = NULL;
  if (napi_get_value_string_utf8(env, value, NULL, 0, &length) != napi_ok) return NULL;
  buffer = (char *)malloc(length + 1);
  if (buffer == NULL) return NULL;
  if (napi_get_value_string_utf8(env, value, buffer, length + 1, &length) != napi_ok) {
    free(buffer);
    return NULL;
  }
  buffer[length] = '\0';
  return buffer;
}

static int get_external(napi_env env, napi_value value, void **out) {
  napi_valuetype type = napi_undefined;
  *out = NULL;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_external) return 0;
  return napi_get_value_external(env, value, out) == napi_ok;
}

static void set_bool_prop(napi_env env, napi_value object, const char *name, int value) {
  napi_value js_value = NULL;
  if (napi_get_boolean(env, value ? true : false, &js_value) == napi_ok) {
    napi_set_named_property(env, object, name, js_value);
  }
}

static void set_number_prop(napi_env env, napi_value object, const char *name, double value) {
  napi_value js_value = NULL;
  if (napi_create_double(env, value, &js_value) == napi_ok) {
    napi_set_named_property(env, object, name, js_value);
  }
}

/* ---------- Native state lifetime ---------- */

static const char *db_error_message(DbState *state) {
  if (state == NULL || state->db == NULL) return "database is closed";
  return sqlite3_errmsg(state->db);
}

static void db_state_release(DbState *state) {
  if (state == NULL) return;
  state->refs -= 1;
  if (state->refs <= 0) free(state);
}

static void stmt_unlink(StmtState *stmt) {
  DbState *db = stmt->db;
  if (stmt->prev != NULL) stmt->prev->next = stmt->next;
  else if (db != NULL && db->stmts == stmt) db->stmts = stmt->next;
  if (stmt->next != NULL) stmt->next->prev = stmt->prev;
  stmt->next = NULL;
  stmt->prev = NULL;
}

/* Finalizes the SQLite statement (if any), unlinks it and releases the DB reference. */
static void stmt_detach(StmtState *stmt) {
  DbState *db = stmt->db;
  if (stmt->stmt != NULL) {
    sqlite3_finalize(stmt->stmt);
    stmt->stmt = NULL;
  }
  if (db != NULL) {
    stmt_unlink(stmt);
    stmt->db = NULL;
    stmt->finalized = 1;
    db_state_release(db);
    return;
  }
  stmt->finalized = 1;
}

static void stmt_finalizer(napi_env env, void *data, void *hint) {
  StmtState *stmt = (StmtState *)data;
  (void)env;
  (void)hint;
  if (stmt == NULL) return;
  if (!stmt->finalized) stmt_detach(stmt);
  free(stmt);
}

/* Finalizes any remaining statements, rolls back the read transaction and closes SQLite. */
static void db_close_internal(DbState *state) {
  if (state == NULL || state->closed) return;
  if (state->db != NULL) sqlite3_progress_handler(state->db, 0, NULL, NULL);
  while (state->stmts != NULL) {
    StmtState *stmt = state->stmts;
    if (stmt->stmt != NULL) {
      sqlite3_finalize(stmt->stmt);
      stmt->stmt = NULL;
    }
    stmt_unlink(stmt);
    stmt->finalized = 1;
    if (stmt->db != NULL) {
      stmt->db = NULL;
      db_state_release(state);
    }
  }
  if (state->db != NULL) {
    sqlite3_exec(state->db, "ROLLBACK", NULL, NULL, NULL);
    sqlite3_close(state->db);
    state->db = NULL;
  }
  state->closed = 1;
}

static void db_finalizer(napi_env env, void *data, void *hint) {
  DbState *state = (DbState *)data;
  (void)env;
  (void)hint;
  if (state == NULL) return;
  db_close_internal(state);
  db_state_release(state);
}

/* ---------- Progress handler: executed VM-opcode and wall-clock cap ---------- */

static int progress_callback(void *arg) {
  DbState *state = (DbState *)arg;
  int vm_hit = 0;
  int wall_hit = 0;
  int64_t next_used = 0;
  int64_t now = 0;

  if (state == NULL || state->closed) return 1;
  if (state->aborted) return 1;

  /* SQLite invokes this callback every `progress_interval` executed VDBE opcodes. */
  next_used = state->vm_ops_used + (int64_t)state->progress_interval;
  if (state->vm_op_budget > 0 && next_used >= state->vm_op_budget) {
    /* Report exactly the budget and never execute beyond it. */
    state->vm_ops_used = state->vm_op_budget;
    state->vm_cap_hit = 1;
    vm_hit = 1;
  } else {
    state->vm_ops_used = next_used;
  }

  now = monotonic_ns();
  if (state->wall_budget_ns > 0 && (now - state->start_ns) >= state->wall_budget_ns) {
    state->wall_cap_hit = 1;
    wall_hit = 1;
  }

  if (vm_hit || wall_hit) {
    state->aborted = 1;
    state->end_ns = now;
    /* Non-zero makes SQLite interrupt the current statement (SQLITE_INTERRUPT). */
    return 1;
  }
  return 0;
}

/* ---------- Exported functions ---------- */

/*
 * open(path, vmOpBudget, wallTimeBudgetMs) -> db handle
 * Opens read-only, enables PRAGMA query_only, starts one deferred read
 * transaction and installs the progress handler with the shared budgets.
 */
static napi_value mode_a_open(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  napi_valuetype t0 = napi_undefined, t1 = napi_undefined, t2 = napi_undefined;
  char *path = NULL;
  double vm_budget_double = 0.0;
  double wall_budget_double = 0.0;
  int64_t vm_budget = 0;
  int64_t wall_budget_ns = 0;
  int64_t start_ns = 0;
  sqlite3 *db = NULL;
  DbState *state = NULL;
  napi_value result = NULL;
  char error_buffer[256];
  int rc = SQLITE_OK;
  int interval = MODE_A_PROGRESS_INTERVAL;

  error_buffer[0] = '\0';
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 3) {
    return throw_type(env, "open(path, vmOpBudget, wallTimeBudgetMs) requires 3 arguments");
  }
  napi_typeof(env, argv[0], &t0);
  napi_typeof(env, argv[1], &t1);
  napi_typeof(env, argv[2], &t2);
  if (t0 != napi_string || t1 != napi_number || t2 != napi_number) {
    return throw_type(env, "open expects (string path, number vmOpBudget, number wallTimeBudgetMs)");
  }
  path = copy_string(env, argv[0]);
  if (path == NULL) return throw_type(env, "open could not read the database path");

  napi_get_value_double(env, argv[1], &vm_budget_double);
  napi_get_value_double(env, argv[2], &wall_budget_double);
  if (!(vm_budget_double >= 1.0 && vm_budget_double <= 9007199254740991.0) ||
      vm_budget_double != (double)(int64_t)vm_budget_double) {
    free(path);
    return throw_type(env, "vmOpBudget must be a positive integer");
  }
  if (!(wall_budget_double > 0.0 && wall_budget_double <= 1000000000.0)) {
    free(path);
    return throw_type(env, "wallTimeBudgetMs must be a positive number of milliseconds");
  }
  vm_budget = (int64_t)vm_budget_double;
  /*
   * The callback counts in fixed-size increments. Keep the effective budget on
   * a callback boundary so the statement is interrupted before any instruction
   * beyond the requested budget executes (1000-opcode budgets are exact).
   */
  if (vm_budget >= (int64_t)MODE_A_PROGRESS_INTERVAL) {
    vm_budget = (vm_budget / (int64_t)MODE_A_PROGRESS_INTERVAL) * (int64_t)MODE_A_PROGRESS_INTERVAL;
  }
  wall_budget_ns = (int64_t)(wall_budget_double * 1000000.0);
  if (wall_budget_ns < 1) {
    free(path);
    return throw_type(env, "wallTimeBudgetMs is out of range");
  }

  start_ns = monotonic_ns();
  rc = sqlite3_open_v2(path, &db, SQLITE_OPEN_READONLY, NULL);
  free(path);
  path = NULL;
  if (rc != SQLITE_OK) {
    if (db != NULL) {
      snprintf(error_buffer, sizeof error_buffer, "%s", sqlite3_errmsg(db));
      sqlite3_close(db);
    } else {
      snprintf(error_buffer, sizeof error_buffer, "unable to open database");
    }
    return throw_sqlite(env, rc, error_buffer);
  }

  state = (DbState *)calloc(1, sizeof(DbState));
  if (state == NULL) {
    sqlite3_close(db);
    return throw_sqlite(env, SQLITE_NOMEM, "out of memory");
  }
  state->db = db;
  state->refs = 1;
  state->vm_op_budget = vm_budget;
  state->vm_ops_used = 0;
  state->vm_cap_hit = 0;
  state->wall_cap_hit = 0;
  state->aborted = 0;
  state->start_ns = start_ns;
  state->wall_budget_ns = wall_budget_ns;
  state->end_ns = 0;
  state->stmts = NULL;
  state->closed = 0;
  if (vm_budget < (int64_t)MODE_A_PROGRESS_INTERVAL) interval = (int)vm_budget;
  if (interval < 1) interval = 1;
  state->progress_interval = interval;

  rc = sqlite3_exec(state->db, "PRAGMA query_only = ON", NULL, NULL, NULL);
  if (rc == SQLITE_OK) {
    sqlite3_stmt *check = NULL;
    rc = sqlite3_prepare_v2(state->db, "PRAGMA query_only", -1, &check, NULL);
    if (rc == SQLITE_OK) {
      int step_rc = sqlite3_step(check);
      int query_only_on = 0;
      if (step_rc == SQLITE_ROW) {
        query_only_on = sqlite3_column_int64(check, 0) == 1;
      } else {
        rc = step_rc;
      }
      sqlite3_finalize(check);
      if (rc == SQLITE_OK && !query_only_on) {
        rc = SQLITE_ERROR;
        snprintf(error_buffer, sizeof error_buffer, "PRAGMA query_only could not be enabled");
      }
    } else {
      snprintf(error_buffer, sizeof error_buffer, "%s", sqlite3_errmsg(state->db));
    }
  } else {
    snprintf(error_buffer, sizeof error_buffer, "%s", sqlite3_errmsg(state->db));
  }
  if (rc == SQLITE_OK) {
    rc = sqlite3_exec(state->db, "BEGIN DEFERRED", NULL, NULL, NULL);
    if (rc != SQLITE_OK) {
      snprintf(error_buffer, sizeof error_buffer, "%s", sqlite3_errmsg(state->db));
    }
  }
  if (rc != SQLITE_OK) {
    if (error_buffer[0] == '\0') snprintf(error_buffer, sizeof error_buffer, "%s", sqlite3_errmsg(state->db));
    db_close_internal(state);
    db_state_release(state);
    return throw_sqlite(env, rc, error_buffer);
  }

  sqlite3_progress_handler(state->db, state->progress_interval, progress_callback, state);
  if (napi_create_external(env, state, db_finalizer, NULL, &result) != napi_ok) {
    db_close_internal(state);
    db_state_release(state);
    return throw_sqlite(env, SQLITE_NOMEM, "could not create the database handle");
  }
  return result;
}

/* prepare(db, sql) -> statement handle */
static napi_value mode_a_prepare(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_valuetype t1 = napi_undefined;
  DbState *state = NULL;
  char *sql = NULL;
  sqlite3_stmt *sqlite_stmt = NULL;
  StmtState *stmt = NULL;
  napi_value result = NULL;
  int rc = SQLITE_OK;

  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2) {
    return throw_type(env, "prepare(db, sql) requires 2 arguments");
  }
  if (!get_external(env, argv[0], (void **)&state) || state == NULL) {
    return throw_type(env, "prepare expects a database handle");
  }
  napi_typeof(env, argv[1], &t1);
  if (t1 != napi_string) return throw_type(env, "prepare expects a SQL string");
  if (state->closed || state->db == NULL) return throw_sqlite(env, SQLITE_MISUSE, "database is closed");
  sql = copy_string(env, argv[1]);
  if (sql == NULL) return throw_type(env, "prepare could not read the SQL string");

  rc = sqlite3_prepare_v2(state->db, sql, -1, &sqlite_stmt, NULL);
  if (rc == SQLITE_OK) {
    free(sql);
    sql = NULL;
    if (sqlite_stmt == NULL) return throw_sqlite(env, SQLITE_ERROR, "empty SQL statement");
    stmt = (StmtState *)calloc(1, sizeof(StmtState));
    if (stmt == NULL) {
      sqlite3_finalize(sqlite_stmt);
      return throw_sqlite(env, SQLITE_NOMEM, "out of memory");
    }
    stmt->db = state;
    stmt->stmt = sqlite_stmt;
    stmt->finalized = 0;
    stmt->prev = NULL;
    stmt->next = state->stmts;
    if (state->stmts != NULL) state->stmts->prev = stmt;
    state->stmts = stmt;
    state->refs += 1;
    if (napi_create_external(env, stmt, stmt_finalizer, NULL, &result) != napi_ok) {
      stmt_detach(stmt);
      free(stmt);
      return throw_sqlite(env, SQLITE_NOMEM, "could not create the statement handle");
    }
    return result;
  }

  {
    char error_buffer[256];
    snprintf(error_buffer, sizeof error_buffer, "%s", sqlite3_errmsg(state->db));
    free(sql);
    return throw_sqlite(env, rc, error_buffer);
  }
}

/* bind(stmt, [values]) -> undefined; values are string | integer number | null */
static napi_value mode_a_bind(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  StmtState *stmt = NULL;
  bool is_array = false;
  uint32_t length = 0;
  uint32_t index = 0;
  int rc = SQLITE_OK;

  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2) {
    return throw_type(env, "bind(stmt, params) requires 2 arguments");
  }
  if (!get_external(env, argv[0], (void **)&stmt) || stmt == NULL) {
    return throw_type(env, "bind expects a statement handle");
  }
  if (stmt->finalized || stmt->stmt == NULL) return throw_sqlite(env, SQLITE_MISUSE, "statement is finalized");
  if (napi_is_array(env, argv[1], &is_array) != napi_ok || !is_array) {
    return throw_type(env, "bind expects an array of parameters");
  }
  napi_get_array_length(env, argv[1], &length);

  rc = sqlite3_reset(stmt->stmt);
  if (rc == SQLITE_OK) rc = sqlite3_clear_bindings(stmt->stmt);
  if (rc != SQLITE_OK) {
    return throw_sqlite(env, rc, db_error_message(stmt->db));
  }

  for (index = 0; index < length; index += 1) {
    napi_value element = NULL;
    napi_valuetype type = napi_undefined;
    int param_index = (int)index + 1;
    if (napi_get_element(env, argv[1], index, &element) != napi_ok) {
      return throw_type(env, "bind could not read a parameter value");
    }
    napi_typeof(env, element, &type);
    if (type == napi_null || type == napi_undefined) {
      rc = sqlite3_bind_null(stmt->stmt, param_index);
    } else if (type == napi_string) {
      size_t text_length = 0;
      char *text = NULL;
      if (napi_get_value_string_utf8(env, element, NULL, 0, &text_length) != napi_ok) {
        return throw_type(env, "bind could not read a string parameter");
      }
      if (text_length > (size_t)INT_MAX) return throw_type(env, "string parameter is too large");
      text = (char *)malloc(text_length + 1);
      if (text == NULL) return throw_sqlite(env, SQLITE_NOMEM, "out of memory");
      if (napi_get_value_string_utf8(env, element, text, text_length + 1, &text_length) != napi_ok) {
        free(text);
        return throw_type(env, "bind could not read a string parameter");
      }
      rc = sqlite3_bind_text(stmt->stmt, param_index, text, (int)text_length, SQLITE_TRANSIENT);
      free(text);
    } else if (type == napi_number) {
      double number = 0.0;
      napi_get_value_double(env, element, &number);
      if (!(number >= -9007199254740991.0 && number <= 9007199254740991.0) ||
          number != (double)(sqlite3_int64)number) {
        return throw_type(env, "numeric parameters must be safe integers");
      }
      rc = sqlite3_bind_int64(stmt->stmt, param_index, (sqlite3_int64)number);
    } else {
      return throw_type(env, "parameters must be strings, integer numbers or null");
    }
    if (rc != SQLITE_OK) {
      return throw_sqlite(env, rc, db_error_message(stmt->db));
    }
  }
  return NULL;
}

/* columns(stmt) -> string[] */
static napi_value mode_a_columns(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  StmtState *stmt = NULL;
  int count = 0;
  int index = 0;
  napi_value result = NULL;

  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
    return throw_type(env, "columns(stmt) requires the statement handle");
  }
  if (!get_external(env, argv[0], (void **)&stmt) || stmt == NULL) {
    return throw_type(env, "columns expects a statement handle");
  }
  if (stmt->finalized || stmt->stmt == NULL) return throw_sqlite(env, SQLITE_MISUSE, "statement is finalized");
  count = sqlite3_column_count(stmt->stmt);
  if (count < 0) count = 0;
  if (napi_create_array_with_length(env, (size_t)count, &result) != napi_ok) {
    return throw_sqlite(env, SQLITE_NOMEM, "out of memory");
  }
  for (index = 0; index < count; index += 1) {
    const char *name = sqlite3_column_name(stmt->stmt, index);
    napi_value js_name = NULL;
    if (napi_create_string_utf8(env, name != NULL ? name : "", NAPI_AUTO_LENGTH, &js_name) == napi_ok) {
      napi_set_element(env, result, (uint32_t)index, js_name);
    }
  }
  return result;
}

/* Upper bound on the bytes a column would contribute to the JS row. */
static int column_encoded_size(sqlite3_stmt *stmt, int index, size_t *out) {
  int type = sqlite3_column_type(stmt, index);
  if (type == SQLITE_NULL) {
    *out = 0;
    return 0;
  }
  if (type == SQLITE_INTEGER) {
    *out = 24;
    return 0;
  }
  if (type == SQLITE_FLOAT) {
    *out = 32;
    return 0;
  }
  if (type == SQLITE_TEXT || type == SQLITE_BLOB) {
    int bytes = sqlite3_column_bytes(stmt, index);
    *out = bytes > 0 ? (size_t)bytes : 0;
    return 0;
  }
  *out = 32;
  return 0;
}

/* Builds the JS value of one SQLite column. */
static napi_value column_value(napi_env env, sqlite3_stmt *stmt, int index) {
  napi_value value = NULL;
  int type = sqlite3_column_type(stmt, index);
  if (type == SQLITE_NULL) {
    if (napi_get_null(env, &value) != napi_ok) return NULL;
    return value;
  }
  if (type == SQLITE_INTEGER) {
    sqlite3_int64 integer = sqlite3_column_int64(stmt, index);
    if (napi_create_double(env, (double)integer, &value) != napi_ok) return NULL;
    return value;
  }
  if (type == SQLITE_FLOAT) {
    if (napi_create_double(env, sqlite3_column_double(stmt, index), &value) != napi_ok) return NULL;
    return value;
  }
  if (type == SQLITE_TEXT) {
    const unsigned char *text = sqlite3_column_text(stmt, index);
    int bytes = sqlite3_column_bytes(stmt, index);
    if (bytes < 0) bytes = 0;
    if (napi_create_string_utf8(env, text != NULL ? (const char *)text : "", (size_t)bytes, &value) != napi_ok) return NULL;
    return value;
  }
  if (type == SQLITE_BLOB) {
    const void *blob = sqlite3_column_blob(stmt, index);
    int bytes = sqlite3_column_bytes(stmt, index);
    if (bytes < 0) bytes = 0;
    if (napi_create_buffer_copy(env, (size_t)bytes, blob != NULL ? blob : "", NULL, &value) != napi_ok) return NULL;
    return value;
  }
  if (napi_get_null(env, &value) != napi_ok) return NULL;
  return value;
}

/*
 * step(stmt) -> { done: true } | { done: false, row: unknown[] } |
 *               { error: { code, message, interrupt, vmCapHit, wallCapHit } }
 */
static napi_value mode_a_step(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  StmtState *stmt = NULL;
  DbState *state = NULL;
  napi_value result = NULL;
  napi_valuetype limit_type = napi_undefined;
  double limit_double = 0.0;
  size_t max_row_bytes = 0;
  int rc = SQLITE_OK;

  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2) {
    return throw_type(env, "step(stmt, maxRowBytes) requires a statement handle and a row byte limit");
  }
  if (!get_external(env, argv[0], (void **)&stmt) || stmt == NULL) {
    return throw_type(env, "step expects a statement handle");
  }
  if (napi_typeof(env, argv[1], &limit_type) != napi_ok || limit_type != napi_number
    || napi_get_value_double(env, argv[1], &limit_double) != napi_ok
    || !(limit_double >= 0.0) || limit_double > 9007199254740991.0) {
    return throw_type(env, "step expects a non-negative numeric row byte limit");
  }
  max_row_bytes = (size_t)limit_double;
  if (stmt->finalized || stmt->stmt == NULL) return throw_sqlite(env, SQLITE_MISUSE, "statement is finalized");
  state = stmt->db;
  if (state == NULL || state->closed || state->db == NULL) return throw_sqlite(env, SQLITE_MISUSE, "database is closed");

  rc = sqlite3_step(stmt->stmt);
  if (napi_create_object(env, &result) != napi_ok) {
    return throw_sqlite(env, SQLITE_NOMEM, "out of memory");
  }
  if (rc == SQLITE_ROW) {
    int count = sqlite3_column_count(stmt->stmt);
    int index = 0;
    size_t total_bytes = 0;
    napi_value row = NULL;
    if (count < 0) count = 0;
    /* Enforce the row byte cap on SQLite columns before creating any JS
     * strings/Buffers for this row. */
    for (index = 0; index < count; index += 1) {
      size_t cell_bytes = 0;
      if (column_encoded_size(stmt->stmt, index, &cell_bytes) != 0) {
        return throw_sqlite(env, SQLITE_ERROR, "could not measure a result column");
      }
      if (cell_bytes > max_row_bytes || total_bytes > max_row_bytes - cell_bytes) {
        set_bool_prop(env, result, "done", 0);
        set_bool_prop(env, result, "rowTooLarge", 1);
        return result;
      }
      total_bytes += cell_bytes;
    }
    if (napi_create_array_with_length(env, (size_t)count, &row) != napi_ok) {
      return throw_sqlite(env, SQLITE_NOMEM, "out of memory");
    }
    for (index = 0; index < count; index += 1) {
      napi_value value = column_value(env, stmt->stmt, index);
      if (value == NULL) return throw_sqlite(env, SQLITE_NOMEM, "could not convert a result value");
      napi_set_element(env, row, (uint32_t)index, value);
    }
    set_bool_prop(env, result, "done", 0);
    napi_set_named_property(env, result, "row", row);
    return result;
  }
  if (rc == SQLITE_DONE) {
    set_bool_prop(env, result, "done", 1);
    return result;
  }

  {
    const char *message = state->db != NULL ? sqlite3_errmsg(state->db) : "database is closed";
    napi_value error = NULL;
    napi_value js_message = NULL;
    napi_value js_code = NULL;
    if (napi_create_object(env, &error) != napi_ok) {
      return throw_sqlite(env, SQLITE_NOMEM, "out of memory");
    }
    if (napi_create_int32(env, rc, &js_code) == napi_ok) napi_set_named_property(env, error, "code", js_code);
    if (napi_create_string_utf8(env, message != NULL ? message : "SQLite error", NAPI_AUTO_LENGTH, &js_message) == napi_ok) {
      napi_set_named_property(env, error, "message", js_message);
    }
    set_bool_prop(env, error, "interrupt", rc == SQLITE_INTERRUPT || state->aborted);
    set_bool_prop(env, error, "vmCapHit", state->vm_cap_hit);
    set_bool_prop(env, error, "wallCapHit", state->wall_cap_hit);
    napi_set_named_property(env, result, "error", error);
    set_bool_prop(env, result, "done", 0);
    return result;
  }
}

/* finalize(stmt) -> undefined */
static napi_value mode_a_finalize(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  StmtState *stmt = NULL;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
    return throw_type(env, "finalize(stmt) requires the statement handle");
  }
  if (!get_external(env, argv[0], (void **)&stmt) || stmt == NULL) {
    return throw_type(env, "finalize expects a statement handle");
  }
  if (!stmt->finalized) stmt_detach(stmt);
  return NULL;
}

/* usage(db) -> vm-opcode, wall-clock and abort accounting for the connection */
static napi_value mode_a_usage(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  DbState *state = NULL;
  napi_value result = NULL;
  int64_t end_ns = 0;
  double used_ms = 0.0;

  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
    return throw_type(env, "usage(db) requires the database handle");
  }
  if (!get_external(env, argv[0], (void **)&state) || state == NULL) {
    return throw_type(env, "usage expects a database handle");
  }
  if (napi_create_object(env, &result) != napi_ok) {
    return throw_sqlite(env, SQLITE_NOMEM, "out of memory");
  }
  end_ns = state->end_ns != 0 ? state->end_ns : monotonic_ns();
  used_ms = (double)(end_ns - state->start_ns) / 1000000.0;
  if (used_ms < 0.0) used_ms = 0.0;
  set_number_prop(env, result, "vmOpBudget", (double)state->vm_op_budget);
  set_number_prop(env, result, "vmOpsUsed", (double)state->vm_ops_used);
  set_bool_prop(env, result, "vmOpCapHit", state->vm_cap_hit);
  set_number_prop(env, result, "progressInterval", (double)state->progress_interval);
  set_number_prop(env, result, "wallTimeBudgetMs", (double)state->wall_budget_ns / 1000000.0);
  set_number_prop(env, result, "wallTimeUsedMs", used_ms);
  set_bool_prop(env, result, "wallTimeCapHit", state->wall_cap_hit);
  set_bool_prop(env, result, "aborted", state->aborted);
  set_bool_prop(env, result, "closed", state->closed);
  return result;
}

/* close(db) -> undefined */
static napi_value mode_a_close(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  DbState *state = NULL;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
    return throw_type(env, "close(db) requires the database handle");
  }
  if (!get_external(env, argv[0], (void **)&state) || state == NULL) {
    return throw_type(env, "close expects a database handle");
  }
  db_close_internal(state);
  return NULL;
}

static void set_function(napi_env env, napi_value exports, const char *name, napi_callback callback) {
  napi_value function = NULL;
  if (napi_create_function(env, name, NAPI_AUTO_LENGTH, callback, NULL, &function) == napi_ok) {
    napi_set_named_property(env, exports, name, function);
  }
}

NAPI_MODULE_INIT() {
  set_function(env, exports, "open", mode_a_open);
  set_function(env, exports, "prepare", mode_a_prepare);
  set_function(env, exports, "bind", mode_a_bind);
  set_function(env, exports, "columns", mode_a_columns);
  set_function(env, exports, "step", mode_a_step);
  set_function(env, exports, "finalize", mode_a_finalize);
  set_function(env, exports, "usage", mode_a_usage);
  set_function(env, exports, "close", mode_a_close);
  return exports;
}
