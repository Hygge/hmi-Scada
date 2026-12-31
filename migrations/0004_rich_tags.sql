-- 完善变量模型：作用域(外部/内部/共享/系统)、变量组、自定义结构体引用、采集间隔、采集模式、字节序
ALTER TABLE tags DROP CONSTRAINT IF EXISTS tags_device_id_fkey;

ALTER TABLE tags
    ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'external',
    ADD COLUMN IF NOT EXISTS group_name TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS udt_name TEXT,
    ADD COLUMN IF NOT EXISTS poll_interval_ms INT NOT NULL DEFAULT 500,
    ADD COLUMN IF NOT EXISTS acquisition_mode TEXT NOT NULL DEFAULT 'service',
    ADD COLUMN IF NOT EXISTS byte_order TEXT NOT NULL DEFAULT 'ABCD';
