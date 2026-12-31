CREATE TABLE security_accounts(name TEXT PRIMARY KEY, body JSONB NOT NULL);
CREATE INDEX audit_project_cursor ON audit_logs ((payload->>'projectId'),id DESC);
