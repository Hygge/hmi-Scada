CREATE TABLE IF NOT EXISTS project_versions (
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    id UUID NOT NULL,
    kind TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    metadata JSONB NOT NULL,
    snapshot JSONB NOT NULL,
    PRIMARY KEY(project_id,id)
);
CREATE INDEX IF NOT EXISTS project_versions_time ON project_versions(project_id,created_at DESC);
