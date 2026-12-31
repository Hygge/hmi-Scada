ALTER TABLE tags ADD COLUMN expression TEXT,
    ADD COLUMN initial_value JSONB,
    ADD COLUMN retain BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN retained_value JSONB;

-- Former runtime defaults now travel with the demonstration project.
UPDATE tags SET initial_value='true'::jsonb
WHERE project_id='00000000-0000-4000-8000-000000000001' AND id='MEM.AUTO_MODE'
    AND scope='internal' AND data_type='bool';
UPDATE tags SET initial_value='0.65'::jsonb
WHERE project_id='00000000-0000-4000-8000-000000000001' AND id='SHARED.PLANT_SETPOINT'
    AND scope='shared' AND data_type='float' AND coalesce(min_value,0)<=0.65 AND coalesce(max_value,1)>=0.65;
