CREATE TABLE IF NOT EXISTS source(id INTEGER PRIMARY KEY CHECK(id=1), uuid TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS delivery(
    project_id TEXT PRIMARY KEY, last_seq INTEGER NOT NULL DEFAULT 0,
    last_attempt_ms INTEGER NOT NULL DEFAULT 0, last_success_ms INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0, retry_at_ms INTEGER NOT NULL DEFAULT 0,
    last_error TEXT, pending_points INTEGER NOT NULL DEFAULT 0,
    pending_batches INTEGER NOT NULL DEFAULT 0, last_batch_id TEXT
);
CREATE TABLE IF NOT EXISTS pending(
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL REFERENCES delivery(project_id),
    count INTEGER NOT NULL, body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS pending_order ON pending(project_id,seq);
CREATE TRIGGER IF NOT EXISTS acknowledge AFTER DELETE ON pending BEGIN
    UPDATE delivery SET pending_points=pending_points-OLD.count,
        pending_batches=pending_batches-1 WHERE project_id=OLD.project_id;
END;
