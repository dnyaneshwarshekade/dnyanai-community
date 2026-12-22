BEGIN IMMEDIATE;
UPDATE team_sync_state SET cursor_json=json_set(cursor_json,'$.t3.versions',
    json((SELECT json_group_object(source_event_id,fingerprint) FROM team_sync_versions))), classifier_version=NULL;
DROP TABLE IF EXISTS team_sync_versions;
PRAGMA user_version=1;
COMMIT;
