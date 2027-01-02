CREATE TABLE game_session_transition_quarantine_canonical (
  transition_id TEXT PRIMARY KEY REFERENCES game_session_transitions_canonical(transition_id) ON DELETE CASCADE,
  revision_token TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason = 'invalid-intent'),
  quarantined_at_ms INTEGER NOT NULL CHECK (quarantined_at_ms BETWEEN 0 AND 9007199254740991)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER game_session_transition_quarantine_invalidate
AFTER UPDATE OF payload_json, status ON game_session_transitions_canonical
WHEN NEW.status != 'pending' OR NEW.payload_json != OLD.payload_json
BEGIN
  DELETE FROM game_session_transition_quarantine_canonical WHERE transition_id = OLD.transition_id;
END;
