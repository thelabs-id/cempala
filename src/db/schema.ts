// src/db/schema.ts
//
// Raw SQL schema + migrations (no ORM). Five tables, documented column by
// column inline below. Idempotent: every CREATE uses IF NOT EXISTS so
// migrations can be re-run.

export const SCHEMA_SQL = `
-- Five tables: agents, messages, tasks, approved_paths, audit_log.
-- (schema_version was a 6th metadata table in a previous iteration; it was
-- unused and has been removed to keep the table count honest with the spec.)
--
-- The DROP TABLE below is a no-op on fresh databases and a one-time
-- cleanup on databases created by older builds that had the metadata
-- table. Without it, those DBs would keep the orphan table forever
-- even though the constant that used to populate it
-- (SCHEMA_VERSION) is gone.

CREATE TABLE IF NOT EXISTS agents (
  id            TEXT NOT NULL PRIMARY KEY,
  display_name  TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id            TEXT NOT NULL PRIMARY KEY,
  from_agent    TEXT NOT NULL REFERENCES agents(id),
  to_agent      TEXT NOT NULL REFERENCES agents(id),
  thread_id     TEXT,
  content       TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  read_at       INTEGER
);

CREATE INDEX IF NOT EXISTS idx_messages_to_unread
  ON messages(to_agent, read_at);

CREATE TABLE IF NOT EXISTS tasks (
  id            TEXT NOT NULL PRIMARY KEY,
  description   TEXT NOT NULL,
  -- created_by is the caller's identity for the audit row (G2). The
  -- dispatch path is allowed to leave this NULL when the caller
  -- didn't identify itself — see tools/dispatch.ts. FKs to agents(id)
  -- are still enforced when the value is present.
  created_by    TEXT REFERENCES agents(id),
  assigned_to   TEXT REFERENCES agents(id),
  cwd           TEXT NOT NULL,
  status        TEXT NOT NULL
                CHECK (status IN ('pending','needs_approval','claimed','running','completed','failed','rejected')),
  result        TEXT,
  exit_code     INTEGER,
  via           TEXT NOT NULL CHECK (via IN ('mailbox','dispatch')),
  pid           INTEGER,
  -- Whether pid is the agent itself rather than a launcher in front of it
  -- (1/0/NULL). False only for a Windows .cmd shim — see platform/spawn.ts.
  -- This has to be PERSISTED, not re-derived: after a server restart it is
  -- what tells liveness whether a dead pid is conclusive proof the run ended
  -- (the pid was the agent) or says nothing at all (it was only the shim).
  -- NULL, from rows written by earlier builds, is read as the conservative
  -- "not necessarily the agent".
  pid_is_agent  INTEGER,
  -- Cancellation (cancel_task). A cancelled task is stored as failed with
  -- cancelled_at set, rather than as a new status: adding one to the CHECK
  -- above means rebuilding the table, which is unsafe while an older cempala
  -- may have the same database open. cancel_requested_at records a request
  -- whose termination could not yet be confirmed; see POST_MIGRATION_SQL.
  cancel_requested_at INTEGER,
  cancelled_at  INTEGER,
  -- Set only when cancel_task CONFIRMED the process tree is gone. Separate
  -- from cancelled_at on purpose: a row can be logically cancelled (the
  -- trigger below) while its process was never shown to have stopped.
  terminated_at INTEGER,
  -- The OS start time of pid (unix ms), read right after launch. It is the
  -- process's identity for cancel_task: a pid alone can be reused by an
  -- unrelated process, and signalling that would be the worst bug here.
  pid_started_at INTEGER,
  -- The same start time as the OS's own lossless value (Windows 100ns
  -- ticks; Linux boot time + clock ticks; macOS ps lstart). Identity is
  -- compared on THIS, never on the rounded milliseconds above.
  pid_start_token TEXT,
  -- Caller-chosen idempotency key (dispatch / create_task request_key):
  -- a retry carrying the same key returns this row instead of starting a
  -- second run. Unique per creator; the index is in POST_MIGRATION_SQL,
  -- since it has to run after this column exists.
  request_key   TEXT,
  -- What network restriction the spawned run was under (FR-13), recorded
  -- at start so a later answer about this row can repeat it honestly.
  network_enforcement TEXT,
  -- For a read-only run, how writes were blocked ('sandboxed' | 'tools_only');
  -- NULL for an ordinary run that may write.
  read_only_enforcement TEXT,
  -- The agent's OWN session id (Codex thread, Claude session, Antigravity
  -- conversation, OpenCode session), so continue_task can resume it.
  agent_session_id TEXT,
  -- The task this one continues (continue_task); NULL for a fresh one.
  parent_task_id TEXT,
  -- Worktree isolation (dispatch isolation: "worktree"): where the task ran,
  -- on which branch, from which commit. The row's cwd is the worktree path.
  worktree_path TEXT,
  worktree_branch TEXT,
  worktree_base TEXT,
  -- The repository it belongs to, so cleanup can still find the branch
  -- after the worktree itself is gone.
  worktree_repo TEXT,
  -- The worktree's own git admin directory (.git/worktrees/<name>): its
  -- identity, so a different worktree later made at the same path is not
  -- mistaken for it.
  worktree_gitdir TEXT,
  -- Set when the worktree is removed (remove_worktree, or retention).
  worktree_removed_at INTEGER,
  -- Windows: the real agent a .cmd launcher started, and its OS start time
  -- (a token as in pid_start_token), recorded at launch while the launcher
  -- still held it — so the agent can be identified after the launcher exits.
  agent_pid INTEGER,
  agent_pid_token TEXT,
  -- A removal in progress (a claim, see tools/worktree.ts). Recoverable: a
  -- claim older than a few minutes is a server that died mid-removal.
  worktree_removing_at INTEGER,
  -- Immutable digest of a keyed request (see request-key.ts), compared on
  -- retry instead of columns other tools are allowed to rewrite.
  request_fingerprint TEXT,
  -- The allowed_tools a dispatch ran with (sorted JSON array), or NULL for
  -- none. A continuation inherits it and may only narrow it.
  allowed_tools TEXT,
  output_file   TEXT,
  created_at    INTEGER NOT NULL,
  claimed_at    INTEGER,
  started_at    INTEGER,
  completed_at  INTEGER
);

CREATE INDEX IF NOT EXISTS idx_tasks_status
  ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_assigned_status
  ON tasks(assigned_to, status);
CREATE INDEX IF NOT EXISTS idx_tasks_running
  ON tasks(status, started_at) WHERE status = 'running';

CREATE TABLE IF NOT EXISTS approved_paths (
  path          TEXT NOT NULL PRIMARY KEY,
  approved_by   TEXT NOT NULL REFERENCES agents(id),
  approved_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id              INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  timestamp       INTEGER NOT NULL,
  tool            TEXT NOT NULL,
  args_json       TEXT NOT NULL,
  agent_id        TEXT,
  result_summary  TEXT NOT NULL,
  duration_ms     INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_timestamp
  ON audit_log(timestamp);

-- Drop the now-unused metadata table from older builds. Idempotent:
-- no-op on DBs that never had it.
DROP TABLE IF EXISTS schema_version;

-- Idempotent seed for the agents we ship wired up. This is the only
-- seeding the system does — any other agent id is added at runtime when
-- it is first referenced.
--
-- INSERT OR IGNORE means this also seeds antigravity into databases
-- created by an earlier build, on the next open, without a migration:
-- the two existing rows are ignored and the new one lands. It matters
-- because messages.from_agent / tasks.assigned_to are foreign keys, so
-- an unseeded id would fail at the first mailbox hand-off rather than
-- at anything that reads this table.
INSERT OR IGNORE INTO agents(id, display_name, created_at) VALUES
  ('claude',      'Claude Code',     0),
  ('codex',       'Codex CLI',       0),
  ('antigravity', 'Antigravity CLI', 0),
  ('opencode',    'OpenCode CLI',    0);
`;

/**
 * Additive column migrations for databases created by earlier builds.
 *
 * The schema above is all `CREATE TABLE IF NOT EXISTS`, which does nothing to
 * a table that already exists — so a new column has to be added explicitly or
 * an upgraded cempala would fail every query mentioning it. SQLite has no
 * `ADD COLUMN IF NOT EXISTS`, hence the table_info check at the call site.
 *
 * Keep these additive and nullable: an older cempala should still be able to
 * open a newer database, and two versions may well be running side by side
 * (one registered with Claude, one with Codex).
 */
export const COLUMN_MIGRATIONS: ReadonlyArray<{ table: string; column: string; ddl: string }> = [
  { table: "tasks", column: "pid_is_agent", ddl: "ALTER TABLE tasks ADD COLUMN pid_is_agent INTEGER" },
  { table: "tasks", column: "cancel_requested_at", ddl: "ALTER TABLE tasks ADD COLUMN cancel_requested_at INTEGER" },
  { table: "tasks", column: "cancelled_at", ddl: "ALTER TABLE tasks ADD COLUMN cancelled_at INTEGER" },
  { table: "tasks", column: "request_key", ddl: "ALTER TABLE tasks ADD COLUMN request_key TEXT" },
  { table: "tasks", column: "network_enforcement", ddl: "ALTER TABLE tasks ADD COLUMN network_enforcement TEXT" },
  { table: "tasks", column: "read_only_enforcement", ddl: "ALTER TABLE tasks ADD COLUMN read_only_enforcement TEXT" },
  { table: "tasks", column: "agent_session_id", ddl: "ALTER TABLE tasks ADD COLUMN agent_session_id TEXT" },
  { table: "tasks", column: "parent_task_id", ddl: "ALTER TABLE tasks ADD COLUMN parent_task_id TEXT" },
  { table: "tasks", column: "worktree_path", ddl: "ALTER TABLE tasks ADD COLUMN worktree_path TEXT" },
  { table: "tasks", column: "worktree_branch", ddl: "ALTER TABLE tasks ADD COLUMN worktree_branch TEXT" },
  { table: "tasks", column: "worktree_base", ddl: "ALTER TABLE tasks ADD COLUMN worktree_base TEXT" },
  { table: "tasks", column: "worktree_repo", ddl: "ALTER TABLE tasks ADD COLUMN worktree_repo TEXT" },
  { table: "tasks", column: "worktree_gitdir", ddl: "ALTER TABLE tasks ADD COLUMN worktree_gitdir TEXT" },
  { table: "tasks", column: "worktree_removed_at", ddl: "ALTER TABLE tasks ADD COLUMN worktree_removed_at INTEGER" },
  { table: "tasks", column: "worktree_removing_at", ddl: "ALTER TABLE tasks ADD COLUMN worktree_removing_at INTEGER" },
  { table: "tasks", column: "agent_pid", ddl: "ALTER TABLE tasks ADD COLUMN agent_pid INTEGER" },
  { table: "tasks", column: "agent_pid_token", ddl: "ALTER TABLE tasks ADD COLUMN agent_pid_token TEXT" },
  { table: "tasks", column: "terminated_at", ddl: "ALTER TABLE tasks ADD COLUMN terminated_at INTEGER" },
  { table: "tasks", column: "pid_started_at", ddl: "ALTER TABLE tasks ADD COLUMN pid_started_at INTEGER" },
  { table: "tasks", column: "pid_start_token", ddl: "ALTER TABLE tasks ADD COLUMN pid_start_token TEXT" },
  { table: "tasks", column: "request_fingerprint", ddl: "ALTER TABLE tasks ADD COLUMN request_fingerprint TEXT" },
  { table: "tasks", column: "allowed_tools", ddl: "ALTER TABLE tasks ADD COLUMN allowed_tools TEXT" },
  // The restrictions a run was GRANTED, recorded when it starts — distinct
  // from network_enforcement / read_only_enforcement, which report what was
  // applied to a process and are null when none started. continue_task reads
  // a session's ceiling from these (falling back to the enforcement columns
  // for rows recorded before they existed).
  { table: "tasks", column: "policy_allow_network", ddl: "ALTER TABLE tasks ADD COLUMN policy_allow_network INTEGER" },
  { table: "tasks", column: "policy_read_only", ddl: "ALTER TABLE tasks ADD COLUMN policy_read_only INTEGER" },
  // What kind of task, when not a plain one: "review" (the review tool),
  // so check_task knows to parse a verdict out of its result.
  { table: "tasks", column: "task_kind", ddl: "ALTER TABLE tasks ADD COLUMN task_kind TEXT" },
  // What the run cost as its agent reported it (JSON, see tools/usage.ts),
  // recorded once the run has finished, so it outlives the capture.
  { table: "tasks", column: "usage", ddl: "ALTER TABLE tasks ADD COLUMN usage TEXT" },
  // Set while a launched process may exist that no pid on the row speaks
  // for yet (tools/dispatch.ts): usage is not final while it is set.
  { table: "tasks", column: "usage_pending", ddl: "ALTER TABLE tasks ADD COLUMN usage_pending INTEGER" },
];

/**
 * A cancel request wins over whatever settles the row after it.
 *
 * When cancel_task cannot confirm the process tree is gone (a Windows shim
 * whose pid already died, say), it records cancel_requested_at and leaves the
 * row running. Five code paths can later settle that row — check_task,
 * dispatch's three, the reaper — plus the agent's own complete_task, and an
 * OLDER cempala sharing this database knows nothing about cancellation at
 * all. A trigger is the one place all of them pass through, so the rule
 * cannot be skipped by any of them: a run that settles after a cancel was
 * requested is recorded as cancelled, with its output attached rather than
 * discarded. (A verdict already in the output when the cancel arrived stands
 * — cancel_task reconciles first and only requests cancellation of a task
 * that was still running.)
 *
 * Run AFTER the column migrations, since it names their columns. SQLite's
 * recursive_triggers is off by default, so the inner UPDATE does not refire.
 */
export const POST_MIGRATION_SQL = `
-- One row per (creator, request_key): the index IS the idempotency
-- guarantee, so two servers racing the same retry cannot both insert.
-- Partial, so the many rows without a key are not constrained at all.
CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_request_key
  ON tasks(COALESCE(created_by, ''), request_key) WHERE request_key IS NOT NULL;

-- Rows from builds that recorded a run's enforcement BEFORE spawning it: a
-- launch that threw kept the planned value, claiming a sandbox around an
-- agent that never started. Cleared where the row itself proves it: settled
-- failed by the launcher's own spawn-failure record (possibly wrapped by a
-- cancel) — its result text AND its exit code -1, which complete_task never
-- writes, so an agent's own result that merely reads the same is left
-- alone — with no pid ever published. started_at is kept: it records the
-- attempt. The restrictions those values stood for are kept as the row's
-- policy first (SQLite evaluates every SET expression on the old row), so
-- a session's ceiling, and a keyed retry's defaults, read the same as they
-- did before the upgrade. Idempotent, and cheap once nothing matches.
UPDATE tasks
   SET policy_allow_network = COALESCE(policy_allow_network, network_enforcement = 'allowed'),
       policy_read_only = COALESCE(policy_read_only, read_only_enforcement IS NOT NULL),
       network_enforcement = NULL, read_only_enforcement = NULL
 WHERE status = 'failed' AND pid IS NULL AND exit_code = -1
   AND (network_enforcement IS NOT NULL OR read_only_enforcement IS NOT NULL)
   AND (result LIKE 'spawn failed: %'
        OR result LIKE 'cancelled — output that arrived after the cancel request: spawn failed: %');

-- A launch that failed ran no agent, so it used no session. A continuation
-- row carries its session id from the moment it is recorded, and with the
-- enforcement cleared above, an OLDER cempala continuing such a row read it
-- as "not read-only" and resumed the session able to write. Its session id
-- is cleared instead: the row cannot be resumed, by any build (the session
-- itself still can, through the run before it). Idempotent.
UPDATE tasks
   SET agent_session_id = NULL
 WHERE status = 'failed' AND pid IS NULL AND exit_code = -1 AND agent_session_id IS NOT NULL
   AND (result LIKE 'spawn failed: %'
        OR result LIKE 'could not prepare the output capture in %'
        OR result LIKE 'cancelled — output that arrived after the cancel request: spawn failed: %');

CREATE TRIGGER IF NOT EXISTS tasks_cancel_request_wins
AFTER UPDATE OF status ON tasks
WHEN OLD.status = 'running'
 AND NEW.status IN ('completed', 'failed')
 AND NEW.cancel_requested_at IS NOT NULL
 AND NEW.cancelled_at IS NULL
BEGIN
  UPDATE tasks
     SET status = 'failed',
         cancelled_at = COALESCE(NEW.completed_at, CAST(strftime('%s', 'now') AS INTEGER) * 1000),
         result = 'cancelled — output that arrived after the cancel request: ' || COALESCE(NEW.result, '')
   WHERE id = NEW.id;
END;
`;

/**
 * One active run per agent session, enforced by the database.
 *
 * continue_task refuses a session that already has a pending, claimed or
 * running row (`session_busy`), but that check is a read, and the row that
 * would make the session busy is inserted later, by dispatch, after awaited
 * git work for a worktree continuation. Two continuations of one session
 * with different request keys could both pass the read and both resume it:
 * two histories that never see each other's turns, and in a worktree two
 * agents editing one tree. This index makes the insert itself the check, so
 * the second one fails whichever server process it came from.
 *
 * The status list is the same one continue_task's read uses
 * (ACTIVE_SESSION_STATUSES); keep the two in step.
 *
 * Kept out of POST_MIGRATION_SQL on purpose: a database that already holds
 * two active rows for one session (the race this prevents, left by an older
 * build) cannot take a unique index, and failing that statement would roll
 * back the whole migration and stop the server opening at all. The client
 * creates it only when no such pair exists, and tries again on every open;
 * until then ACTIVE_SESSION_TRIGGER_SQL enforces the same rule.
 */
export const ACTIVE_SESSION_STATUSES = ["pending", "claimed", "running"] as const;

export const ACTIVE_SESSION_INDEX_NAME = "idx_tasks_active_session";

const ACTIVE_SESSION_SQL_LIST = ACTIVE_SESSION_STATUSES.map((s) => `'${s}'`).join(", ");

export const ACTIVE_SESSION_INDEX_SQL = `
CREATE UNIQUE INDEX IF NOT EXISTS ${ACTIVE_SESSION_INDEX_NAME}
  ON tasks(agent_session_id)
  WHERE agent_session_id IS NOT NULL AND status IN (${ACTIVE_SESSION_SQL_LIST});
`;

/**
 * The same rule as the index, as triggers — installed on every open, whatever
 * the data. The index cannot be built while an older build's duplicate pair
 * exists, and without these that one pair would leave every session
 * unprotected until some server reopened the database after it settled.
 * A trigger refuses a NEW active row for a busy session but lets rows that
 * are already active move on (pending → running → finished), so an existing
 * pair can still settle. SQLite runs one writer at a time, so the check and
 * the write cannot interleave with another connection's.
 *
 * The message is worded like the index's own error, so
 * isActiveSessionCollision recognises both.
 */
export const ACTIVE_SESSION_TRIGGER_SQL = `
CREATE TRIGGER IF NOT EXISTS tasks_one_active_session_insert
BEFORE INSERT ON tasks
WHEN NEW.agent_session_id IS NOT NULL
 AND NEW.status IN (${ACTIVE_SESSION_SQL_LIST})
 AND EXISTS (SELECT 1 FROM tasks WHERE agent_session_id = NEW.agent_session_id AND status IN (${ACTIVE_SESSION_SQL_LIST}))
BEGIN
  SELECT RAISE(ABORT, 'UNIQUE constraint failed: tasks.agent_session_id (one active run per agent session)');
END;

CREATE TRIGGER IF NOT EXISTS tasks_one_active_session_update
BEFORE UPDATE OF status, agent_session_id ON tasks
WHEN NEW.agent_session_id IS NOT NULL
 AND NEW.status IN (${ACTIVE_SESSION_SQL_LIST})
 AND (OLD.status NOT IN (${ACTIVE_SESSION_SQL_LIST}) OR OLD.agent_session_id IS NOT NEW.agent_session_id)
 AND EXISTS (SELECT 1 FROM tasks WHERE id != NEW.id AND agent_session_id = NEW.agent_session_id AND status IN (${ACTIVE_SESSION_SQL_LIST}))
BEGIN
  SELECT RAISE(ABORT, 'UNIQUE constraint failed: tasks.agent_session_id (one active run per agent session)');
END;
`;

/** Sessions that already have more than one active row; the index cannot be built while any exist. */
export const ACTIVE_SESSION_DUPLICATES_SQL = `
SELECT agent_session_id FROM tasks
 WHERE agent_session_id IS NOT NULL AND status IN (${ACTIVE_SESSION_SQL_LIST})
 GROUP BY agent_session_id HAVING COUNT(*) > 1 LIMIT 1;
`;
