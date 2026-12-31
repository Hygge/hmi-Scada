-- Phase 3: 报警规则与报警事件状态机持久化表
CREATE TABLE IF NOT EXISTS alarm_rules (
    id             TEXT PRIMARY KEY,
    name           TEXT NOT NULL,
    tag_id         TEXT NOT NULL,
    condition      TEXT NOT NULL, -- 'gt' | 'gte' | 'lt' | 'lte' | 'eq_bool' | 'comm_bad'
    threshold      DOUBLE PRECISION,
    severity       TEXT NOT NULL DEFAULT 'warning', -- 'critical' | 'warning' | 'info'
    deadband       DOUBLE PRECISION NOT NULL DEFAULT 0.0,
    delay_secs     INT NOT NULL DEFAULT 0,
    message        TEXT NOT NULL DEFAULT '',
    enabled        BOOLEAN NOT NULL DEFAULT TRUE,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS alarm_events (
    id             UUID PRIMARY KEY,
    rule_id        TEXT NOT NULL,
    rule_name      TEXT NOT NULL,
    tag_id         TEXT NOT NULL,
    severity       TEXT NOT NULL,
    state          TEXT NOT NULL, -- 'active_unacked' | 'active_acked' | 'cleared_unacked' | 'cleared_acked'
    message        TEXT NOT NULL,
    trigger_value  TEXT NOT NULL DEFAULT '',
    triggered_at   TIMESTAMPTZ NOT NULL,
    acked_at       TIMESTAMPTZ,
    acked_by       TEXT,
    cleared_at     TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_alarm_events_triggered
    ON alarm_events (triggered_at DESC);

CREATE INDEX IF NOT EXISTS idx_alarm_events_state
    ON alarm_events (state);
