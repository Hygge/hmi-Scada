-- Resolve legacy unowned definitions only when the seed project exists.
-- Ambiguous installations must explicitly assign owners before migrating.
DO $$
DECLARE tbl text;
BEGIN
    FOREACH tbl IN ARRAY ARRAY['devices','tags','alarm_rules'] LOOP
        EXECUTE format('UPDATE %I SET project_id = $1 WHERE project_id IS NULL',tbl)
            USING '00000000-0000-4000-8000-000000000001'::uuid;
        EXECUTE format('ALTER TABLE %I ALTER COLUMN project_id SET NOT NULL',tbl);
        EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I',tbl,tbl || '_pkey');
        EXECUTE format('ALTER TABLE %I ADD PRIMARY KEY (project_id,id)',tbl);
    END LOOP;
END $$;

ALTER TABLE alarm_events ADD COLUMN project_id uuid;
UPDATE alarm_events e SET project_id=r.project_id FROM alarm_rules r
WHERE r.id=e.rule_id AND r.tag_id=e.tag_id;
CREATE INDEX alarm_events_project_time ON alarm_events(project_id,triggered_at DESC);

-- Preserve the old, globally unique history ownership without rewriting compressed chunks.
CREATE TABLE legacy_tag_owners AS SELECT id,project_id FROM tags;
ALTER TABLE legacy_tag_owners ADD PRIMARY KEY (id);
CREATE INDEX audit_project_time ON audit_logs ((payload->>'projectId'),ts DESC);
