ALTER TABLE profile_canonical_control ADD COLUMN move_revision INTEGER
CHECK (move_revision IS NULL OR (
  typeof(move_revision) = 'integer' AND move_revision BETWEEN 0 AND 9007199254740991
  AND state = CASE move_revision % 2 WHEN 0 THEN 'frozen' ELSE 'active' END
));

-- Once initialized, a profile freeze or resume must advance the coordinated revision.
CREATE TRIGGER profile_move_revision_update BEFORE UPDATE ON profile_canonical_control
WHEN (OLD.move_revision IS NULL AND NEW.move_revision IS NOT NULL
      AND (NEW.state IS NOT OLD.state OR NEW.move_revision > 1))
  OR (OLD.move_revision IS NOT NULL AND NEW.move_revision IS NOT OLD.move_revision + 1)
BEGIN SELECT RAISE(ABORT, 'profile-move-transition-rejected'); END;
