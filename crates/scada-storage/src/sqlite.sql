CREATE TABLE IF NOT EXISTS target(id INTEGER PRIMARY KEY CHECK(id=1), uuid TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS objects(
    kind TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(kind,project_id,id)
);
CREATE UNIQUE INDEX IF NOT EXISTS screen_id ON objects(id) WHERE kind='screen';
CREATE TABLE IF NOT EXISTS audit(
    id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT, ts TEXT NOT NULL, body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_lookup ON audit(project_id,id);
CREATE TABLE IF NOT EXISTS history(
    id INTEGER PRIMARY KEY, project_id TEXT NOT NULL, tag_id TEXT NOT NULL,
    ts INTEGER NOT NULL, body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS history_lookup ON history(project_id,tag_id,ts,id);
CREATE TABLE IF NOT EXISTS progress(
    source_id TEXT NOT NULL, project_id TEXT NOT NULL, last_seq INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(source_id,project_id)
);
CREATE INDEX IF NOT EXISTS history_expiry ON history(project_id,ts);
CREATE INDEX IF NOT EXISTS alarm_event_trace ON objects(project_id,replace(json_extract(body,'$.triggeredAt'),'Z','') DESC,id DESC) WHERE kind='event';
CREATE INDEX IF NOT EXISTS audit_alarm_event ON audit(project_id,json_extract(body,'$.payload.eventId'),id);
CREATE INDEX IF NOT EXISTS audit_alarm_rule ON audit(project_id,json_extract(body,'$.payload.ruleId'),id);

CREATE TABLE IF NOT EXISTS security_accounts(name TEXT PRIMARY KEY, body TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS project_versions (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    kind TEXT NOT NULL,
    created_at TEXT NOT NULL,
    metadata TEXT NOT NULL,
    snapshot TEXT NOT NULL,
    PRIMARY KEY(project_id,id)
);
CREATE INDEX IF NOT EXISTS project_versions_time ON project_versions(project_id,created_at DESC);

-- Runtime values are kept outside configuration exports and snapshots.
CREATE TRIGGER IF NOT EXISTS clear_retained_delete AFTER DELETE ON objects WHEN old.kind='tag'
BEGIN
    DELETE FROM objects WHERE kind='retained' AND project_id=old.project_id AND id=old.id;
END;
CREATE TRIGGER IF NOT EXISTS clear_retained_change AFTER UPDATE OF body ON objects
WHEN old.kind='tag' AND (coalesce(json_extract(new.body,'$.retain'),0)=0
    OR json_extract(old.body,'$.dataType') IS NOT json_extract(new.body,'$.dataType')
    OR json_extract(old.body,'$.scope') IS NOT json_extract(new.body,'$.scope'))
BEGIN
    DELETE FROM objects WHERE kind='retained' AND project_id=old.project_id AND id=old.id;
END;
