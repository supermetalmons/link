CREATE TABLE event_transition_quarantine_canonical (
  transition_id TEXT PRIMARY KEY REFERENCES event_transition_intents_canonical(transition_id) ON DELETE CASCADE,
  revision_token TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason = 'invalid-intent'),
  quarantined_at_ms INTEGER NOT NULL CHECK (quarantined_at_ms BETWEEN 0 AND 9007199254740991)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER event_transition_quarantine_invalidate
AFTER UPDATE OF intent_json, status ON event_transition_intents_canonical
WHEN NEW.status != 'pending' OR NEW.intent_json != OLD.intent_json
BEGIN
  DELETE FROM event_transition_quarantine_canonical WHERE transition_id = OLD.transition_id;
END;
