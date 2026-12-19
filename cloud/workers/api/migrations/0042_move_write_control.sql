CREATE TABLE move_write_control (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  state TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision BETWEEN 0 AND 9007199254740991),
  CHECK (state = CASE revision % 2 WHEN 0 THEN 'frozen' ELSE 'active' END)
) STRICT;

INSERT INTO move_write_control VALUES (1, 'frozen', 0);

CREATE TRIGGER move_write_control_reject_insert BEFORE INSERT ON move_write_control
BEGIN SELECT RAISE(ABORT, 'move-control-permanent'); END;
CREATE TRIGGER move_write_control_reject_delete BEFORE DELETE ON move_write_control
BEGIN SELECT RAISE(ABORT, 'move-control-permanent'); END;

CREATE TRIGGER move_write_control_update BEFORE UPDATE ON move_write_control
WHEN NEW.revision != OLD.revision + 1
  OR NOT EXISTS (
    SELECT 1 FROM application_write_context w
    JOIN application_data_control c ON c.singleton = 1
    WHERE w.singleton = 1 AND w.generation = c.generation AND w.data_epoch = c.data_epoch
      AND w.migration_id IS NULL AND c.phase = 'active'
  )
BEGIN SELECT RAISE(ABORT, 'move-control-transition-rejected'); END;
