-- Only for an offline, backed up DnyanAdmin Team Office derived database.
BEGIN IMMEDIATE;
DROP TABLE IF EXISTS team_activity_index;
DROP TABLE IF EXISTS team_task_alias;
DROP TABLE IF EXISTS team_task_activity;
DROP TABLE IF EXISTS team_sync_state;
PRAGMA user_version=0;
COMMIT;
