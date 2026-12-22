BEGIN IMMEDIATE;
-- Target history for the Quantum / Flow cards. Only an opaque digest of the
-- map target id is stored, never the path, host or profile it was made from.
ALTER TABLE team_task_activity ADD COLUMN target_key TEXT CHECK(target_key IS NULL OR length(target_key)=39);
ALTER TABLE team_task_activity ADD COLUMN exit_code INTEGER CHECK(exit_code IS NULL OR exit_code BETWEEN -1 AND 255);
CREATE INDEX IF NOT EXISTS office_target ON team_task_activity(target_key, occurred_at DESC) WHERE target_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS office_record ON team_task_activity(record_id, occurred_at DESC, id DESC);
-- Force one reconciliation so retained T3 items gain both fields.
UPDATE team_sync_state SET classifier_version=NULL;
PRAGMA user_version=3;
COMMIT;
