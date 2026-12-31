ALTER TABLE alarm_rules ADD COLUMN suppression JSONB;
ALTER TABLE alarm_events ADD COLUMN detail JSONB NOT NULL DEFAULT '{}'::jsonb;
CREATE INDEX alarm_event_trace ON alarm_events(project_id,triggered_at DESC,id DESC);
CREATE INDEX audit_alarm_event ON audit_logs((payload->>'projectId'),(payload->>'eventId'),ts DESC);
CREATE INDEX audit_alarm_rule ON audit_logs((payload->>'projectId'),(payload->>'ruleId'),ts DESC);
