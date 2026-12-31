-- Phase 0 & Phase 1+3 核心 Schema: PostgreSQL 业务配置表 + TimescaleDB 时序表
CREATE EXTENSION IF NOT EXISTS timescaledb;

-- 1. 工程项目表
CREATE TABLE IF NOT EXISTS projects (
    id          UUID PRIMARY KEY,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. 组态画面表 (Schema 版本化 + JSONB 存储节点与画布配置)
CREATE TABLE IF NOT EXISTS screens (
    id             UUID PRIMARY KEY,
    project_id     UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name           TEXT NOT NULL,
    width          INT NOT NULL DEFAULT 1440,
    height         INT NOT NULL DEFAULT 900,
    background     TEXT NOT NULL DEFAULT '#0b1120',
    schema_version INT NOT NULL DEFAULT 1,
    content        JSONB NOT NULL DEFAULT '{"nodes":[]}'::jsonb,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. 采集通道 / 设备表
CREATE TABLE IF NOT EXISTS devices (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    driver_type TEXT NOT NULL, -- 'simulator' | 'modbus_tcp' | 'mqtt' | 'opcua'
    config      JSONB NOT NULL DEFAULT '{}'::jsonb,
    enabled     BOOLEAN NOT NULL DEFAULT TRUE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. 测点定义表 (点表)
CREATE TABLE IF NOT EXISTS tags (
    id             TEXT PRIMARY KEY,
    device_id      TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    name           TEXT NOT NULL,
    data_type      TEXT NOT NULL, -- 'float' | 'int' | 'bool' | 'string'
    unit           TEXT NOT NULL DEFAULT '',
    address        TEXT NOT NULL DEFAULT '',
    writable       BOOLEAN NOT NULL DEFAULT FALSE,
    min_value      DOUBLE PRECISION,
    max_value      DOUBLE PRECISION,
    deadband       DOUBLE PRECISION NOT NULL DEFAULT 0.0,
    archive        BOOLEAN NOT NULL DEFAULT TRUE,
    description    TEXT NOT NULL DEFAULT '',
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5. 操作审计日志 (反控写值审计)
CREATE TABLE IF NOT EXISTS audit_logs (
    id          BIGSERIAL PRIMARY KEY,
    ts          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    operator    TEXT NOT NULL DEFAULT 'anonymous',
    action      TEXT NOT NULL, -- 'write_tag' | 'save_screen' | 'ack_alarm'
    target      TEXT NOT NULL,
    payload     JSONB NOT NULL DEFAULT '{}'::jsonb,
    success     BOOLEAN NOT NULL DEFAULT TRUE,
    message     TEXT NOT NULL DEFAULT ''
);

-- 6. 历史时序表 (TimescaleDB Hypertable)
CREATE TABLE IF NOT EXISTS tag_history (
    ts        TIMESTAMPTZ NOT NULL,
    tag_id    TEXT NOT NULL,
    val_num   DOUBLE PRECISION,
    val_str   TEXT,
    quality   SMALLINT NOT NULL DEFAULT 0 -- 0=Good, 1=Uncertain, 2=Bad
);

SELECT create_hypertable('tag_history', 'ts', chunk_time_interval => INTERVAL '1 day', if_not_exists => TRUE);

CREATE INDEX IF NOT EXISTS idx_tag_history_tag_ts
    ON tag_history (tag_id, ts DESC);

-- 开启列式压缩策略 (超过 7 天的 chunk 自动压缩，按 tag_id 分组)
ALTER TABLE tag_history SET (
    timescaledb.compress,
    timescaledb.compress_segmentby = 'tag_id',
    timescaledb.compress_orderby = 'ts DESC'
);

SELECT add_compression_policy('tag_history', INTERVAL '7 days', if_not_exists => TRUE);

-- 1 分钟连续聚合视图 (供长周期历史趋势图毫秒级查询)
CREATE MATERIALIZED VIEW IF NOT EXISTS tag_history_1m
WITH (timescaledb.continuous) AS
SELECT
    time_bucket('1 minute', ts) AS bucket,
    tag_id,
    avg(val_num) AS avg_val,
    min(val_num) AS min_val,
    max(val_num) AS max_val,
    count(*) AS samples
FROM tag_history
WHERE val_num IS NOT NULL
GROUP BY bucket, tag_id
WITH NO DATA;

SELECT add_continuous_aggregate_policy(
    'tag_history_1m',
    start_offset => INTERVAL '1 hour',
    end_offset => INTERVAL '1 minute',
    schedule_interval => INTERVAL '1 minute',
    if_not_exists => TRUE
);
