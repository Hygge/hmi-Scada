-- The local outbox is tied to this database, independent of changes to its URL.
CREATE TABLE scada_archive_target (
    singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
    id UUID NOT NULL DEFAULT gen_random_uuid()
);
INSERT INTO scada_archive_target DEFAULT VALUES;
CREATE TABLE scada_archive_progress (
    source_id UUID NOT NULL,
    project_id UUID NOT NULL,
    last_seq BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (source_id, project_id)
);
