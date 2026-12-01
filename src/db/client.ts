// src/db/client.ts
//
// Single shared bun:sqlite connection. SQLite's file-locking is the entire
// concurrency model for the multi-writer case (two MCP client processes
// spawning one server each) — bun:sqlite's default journal mode handles it
// at this scale.
//
// We expose a tiny typed wrapper that pre-prepares every statement once and
// hands back a query function per query. No ORM, no query builder — that
// complexity is not earned by five tables.

import { Database, type SQLQueryBindings } from "bun:sqlite";
import { mkdirSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import { SCHEMA_SQL, COLUMN_MIGRATIONS, POST_MIGRATION_SQL, ACTIVE_SESSION_INDEX_SQL, ACTIVE_SESSION_DUPLICATES_SQL, ACTIVE_SESSION_TRIGGER_SQL } from "./schema.ts";

export type SqlParam = SQLQueryBindings | null | undefined;
export type SqlParams = SqlParam[];

export interface DB {
  raw: Database;
  // Generic helper: run a query and get rows back.
  all<T = unknown>(sql: string, params?: SqlParams): T[];
  get<T = unknown>(sql: string, params?: SqlParams): T | undefined;
  // Run a write — INSERT/UPDATE/DELETE — and return changes count.
  run(sql: string, params?: SqlParams): { changes: number; lastInsertRowid: number | bigint };
  // Run inside a deferred transaction (the SQLite default). The
  // callback throws → rollback.
  tx<T>(fn: () => T): T;
  // Run inside an immediate transaction. The write lock is acquired
  // at BEGIN rather than at the first write statement, which is
  // necessary for the read-claim pattern in check_messages
  // (otherwise two concurrent callers can both pass the SELECT
  // window before either UPDATE fires).
  txImmediate<T>(fn: () => T): T;
  // Close (used in tests; servers don't normally close).
  close(): void;
}

/**
 * Open an existing database for inspection only — `cempala --doctor`. Never
 * creates the file, never migrates, never writes rows or schema (SQLite may
 * still create the -wal/-shm sidecars a WAL reader needs, if absent): a diagnostic that upgraded
 * the schema it was asked to report on would hide the very thing it checks.
 * Null when there is no database yet.
 */
export function openDatabaseReadOnly(dbPath: string): Database | null {
  if (!existsSync(dbPath)) return null;
  return new Database(dbPath, { readonly: true });
}

/** Total time `execWithBusyRetry` may spend, waits inside SQLite included. */
const BUSY_RETRY_BUDGET_MS = 5_000;
/** The connection's normal busy_timeout, restored afterwards. */
const BUSY_TIMEOUT_MS = 5_000;

/**
 * Run `sql`, retrying a busy/locked failure, within ONE elapsed-time budget.
 *
 * The budget covers SQLite's own waiting too: a single attempt can sit in
 * the busy handler for the full busy_timeout before failing, so retrying
 * with the normal timeout could take minutes. Each attempt's timeout is
 * capped by what remains of the budget, and the normal timeout is restored.
 */
function execWithBusyRetry(raw: Database, sql: string): void {
  // Monotonic: a wall-clock correction while the database is locked must
  // not stretch (or cut short) the budget.
  const deadline = performance.now() + BUSY_RETRY_BUDGET_MS;
  try {
    for (;;) {
      const remaining = deadline - performance.now();
      raw.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.min(remaining, 1_000))};`);
      try {
        raw.exec(sql);
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // IOERR_TRUNCATE too: on Windows, two processes switching a fresh
        // database to WAL at once can collide truncating the journal. The
        // pragma is idempotent and fails atomically, so a retry is safe.
        const code = (err as { code?: string }).code ?? "";
        const transient = /database is locked|SQLITE_BUSY|SQLITE_IOERR_TRUNCATE/i.test(`${msg} ${code}`);
        if (!transient || performance.now() + 100 >= deadline) throw err;
        Bun.sleepSync(100);
      }
    }
  } finally {
    raw.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
  }
}

export function openDatabase(dbPath: string): DB {
  const parent = dirname(dbPath);
  if (!existsSync(parent)) mkdirSync(parent, { recursive: true });

  const raw = new Database(dbPath, { create: true });
  // Two MCP server processes (Claude's + Codex's) share this DB. WAL
  // allows multiple readers but only one writer at a time; without
  // busy_timeout, the second writer fails immediately with "database
  // is locked" instead of waiting its turn. 5 seconds is a generous
  // bound — typical writes are sub-millisecond.
  //
  // FIRST, before anything else touches the file. Switching journal_mode
  // needs a lock of its own, and with no busy handler installed yet, two
  // servers starting at the same moment had one of them die on the very
  // first pragma with "database is locked" (reproduced on Linux by starting
  // three at once against one database).
  raw.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
  // WAL: better concurrency for two-writer scenario, fine for our scale.
  //
  // Retried by hand, because busy_timeout does not cover it. Switching to
  // WAL means upgrading a read lock to an exclusive one, and when another
  // connection holds a write lock at that moment SQLite returns BUSY at
  // once rather than invoking the busy handler (waiting could deadlock).
  // Measured: three servers opening one database together still lost one
  // to "database is locked" with the timeout set. The mode is persistent,
  // so this only contends on a database's very first opens.
  execWithBusyRetry(raw, "PRAGMA journal_mode = WAL;");
  raw.exec("PRAGMA foreign_keys = ON;");
  raw.exec("PRAGMA synchronous = NORMAL;");

  // Additive column migrations for DBs created by earlier builds. `CREATE
  // TABLE IF NOT EXISTS` above leaves an existing table untouched, so without
  // this an upgraded cempala would fail on every query naming a new column.
  //
  // One IMMEDIATE transaction for the whole upgrade: it takes the write lock
  // before the first column check, so two new servers opening the same old
  // database cannot both see a column missing and both try to add it (the
  // loser would fail with "duplicate column name" and refuse to start). The
  // second one waits on busy_timeout, then finds the work done.
  //
  // SCHEMA_SQL runs inside it too, so a fresh database's tables, the column
  // upgrades and the trigger are created as one unit under one lock.
  raw.transaction(() => {
    raw.exec(SCHEMA_SQL);
    for (const m of COLUMN_MIGRATIONS) {
      const cols = raw.prepare(`PRAGMA table_info(${m.table})`).all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === m.column)) raw.exec(m.ddl);
    }
    // Needs the columns above, so it cannot live in SCHEMA_SQL.
    raw.exec(POST_MIGRATION_SQL);
    // One active run per agent session. The triggers always (they let an
    // existing duplicate pair settle); the index only when the data allows
    // it, since a pair left by an older build would make the CREATE fail and
    // roll back everything above.
    raw.exec(ACTIVE_SESSION_TRIGGER_SQL);
    if (!raw.prepare(ACTIVE_SESSION_DUPLICATES_SQL).get()) raw.exec(ACTIVE_SESSION_INDEX_SQL);
  }).immediate();

  const db: DB = {
    raw,
    all: <T = unknown>(sql: string, params?: SqlParams) =>
      params ? raw.prepare(sql).all(...(params as SQLQueryBindings[])) as T[] : raw.prepare(sql).all() as T[],
    get: <T = unknown>(sql: string, params?: SqlParams) =>
      (params ? raw.prepare(sql).get(...(params as SQLQueryBindings[])) : raw.prepare(sql).get()) as T | undefined,
    run: (sql: string, params?: SqlParams) => {
      const stmt = raw.prepare(sql);
      const r = params ? stmt.run(...(params as SQLQueryBindings[])) : stmt.run();
      return { changes: r.changes, lastInsertRowid: r.lastInsertRowid };
    },
    tx: <T,>(fn: () => T): T => raw.transaction(fn)(),
    txImmediate: <T,>(fn: () => T): T => raw.transaction(fn).immediate(),
    close: () => raw.close(),
  };
  return db;
}
