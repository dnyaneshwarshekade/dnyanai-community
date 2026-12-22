BEGIN IMMEDIATE;
DROP INDEX IF EXISTS office_target;
DROP INDEX IF EXISTS office_record;
ALTER TABLE team_task_activity DROP COLUMN exit_code;
ALTER TABLE team_task_activity DROP COLUMN target_key;
UPDATE team_sync_state SET classifier_version=NULL;
PRAGMA user_version=2;
COMMIT;
