BEGIN IMMEDIATE;
-- Keep large T3 fingerprints outside the frequently updated cursor row.
CREATE TABLE IF NOT EXISTS team_sync_versions (
    source_event_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL
) WITHOUT ROWID;
-- Transfer the previous cursor, then force reconciliation against retained projections.
INSERT OR IGNORE INTO team_sync_versions(source_event_id,fingerprint)
    SELECT j.key,j.value FROM team_sync_state s,json_each(s.cursor_json,'$.t3.versions') j;
UPDATE team_sync_state SET cursor_json=json_remove(cursor_json,'$.t3.versions'), classifier_version=NULL;
PRAGMA user_version=2;
COMMIT;
