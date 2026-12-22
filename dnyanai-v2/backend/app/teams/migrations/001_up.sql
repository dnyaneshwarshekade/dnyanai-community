-- Executed on the dedicated derived database under a writer lock.
BEGIN IMMEDIATE;
CREATE TABLE IF NOT EXISTS team_task_activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_event_id TEXT NOT NULL UNIQUE,
    record_id TEXT NOT NULL,
    task_id TEXT NOT NULL, parent_task_id TEXT, task_title TEXT, task_description TEXT,
    project_id TEXT, project_name TEXT, source TEXT NOT NULL,
    source_message_id TEXT, source_chat_id TEXT,
    thread_id TEXT, parent_thread_id TEXT, agent_id TEXT, agent_name TEXT,
    team_id TEXT, team_name TEXT, team_ids TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(team_ids)),
    assigned_by TEXT, assigned_to TEXT, activity_type TEXT NOT NULL,
    activity_description TEXT NOT NULL, event_type TEXT NOT NULL,
    tool_name TEXT, resource_type TEXT, resource_name TEXT, research_query TEXT, research_source TEXT,
    dependency_team_id TEXT, dependency_task_id TEXT, provider TEXT, model TEXT,
    status TEXT NOT NULL CHECK (status IN ('queued','running','waiting','blocked','completed','failed','cancelled','idle','unknown')),
    priority TEXT, progress REAL CHECK(progress BETWEEN 0 AND 100),
    classification_method TEXT NOT NULL, classification_confidence REAL CHECK(classification_confidence BETWEEN 0 AND 1),
    classification_evidence TEXT NOT NULL CHECK(json_valid(classification_evidence)),
    input_tokens INTEGER CHECK(input_tokens>=0), output_tokens INTEGER CHECK(output_tokens>=0),
    estimated_cost REAL CHECK(estimated_cost>=0),
    occurred_at INTEGER NOT NULL, started_at INTEGER, completed_at INTEGER, duration_ms INTEGER,
    error_summary TEXT, result_summary TEXT, metadata_json TEXT NOT NULL CHECK(json_valid(metadata_json)),
    is_helper INTEGER NOT NULL DEFAULT 0, is_root INTEGER NOT NULL DEFAULT 0,
    corrects TEXT, revision INTEGER NOT NULL, fingerprint TEXT NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    CHECK (completed_at IS NULL OR completed_at<=occurred_at),
    CHECK (started_at IS NULL OR started_at<=occurred_at),
    CHECK (duration_ms IS NULL OR duration_ms>=0)
);
CREATE INDEX IF NOT EXISTS office_task_time ON team_task_activity(task_id, occurred_at, id);
CREATE INDEX IF NOT EXISTS office_task_root ON team_task_activity(task_id, is_root, occurred_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS office_time ON team_task_activity(occurred_at, task_id);
CREATE INDEX IF NOT EXISTS office_thread ON team_task_activity(thread_id, occurred_at);
CREATE INDEX IF NOT EXISTS office_agent ON team_task_activity(agent_id, occurred_at);
CREATE INDEX IF NOT EXISTS office_revision ON team_task_activity(revision, task_id);
CREATE INDEX IF NOT EXISTS office_corrections ON team_task_activity(task_id, corrects, occurred_at) WHERE corrects IS NOT NULL;
-- Secondary membership index only. All metrics live exactly once in team_task_activity.
CREATE TABLE IF NOT EXISTS team_activity_index (
    team_id TEXT NOT NULL, activity_id INTEGER NOT NULL REFERENCES team_task_activity(id) ON DELETE CASCADE,
    PRIMARY KEY(team_id,activity_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS office_activity_id ON team_activity_index(activity_id);
CREATE TABLE IF NOT EXISTS team_task_alias (
    alias TEXT PRIMARY KEY, task_id TEXT NOT NULL, created_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS office_alias_task ON team_task_alias(task_id);
CREATE TABLE IF NOT EXISTS team_sync_state (
    id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL DEFAULT 0,
    reset_revision INTEGER NOT NULL DEFAULT 0, synced_at INTEGER, pruned_at INTEGER,
    cursor_json TEXT NOT NULL DEFAULT '{}', sources_json TEXT NOT NULL DEFAULT '{}',
    warnings_json TEXT NOT NULL DEFAULT '[]', classifier_version TEXT
);
INSERT OR IGNORE INTO team_sync_state(id) VALUES(1);
PRAGMA application_id=1145985359;
PRAGMA user_version=1;
COMMIT;
