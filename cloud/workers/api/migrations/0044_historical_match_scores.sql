ALTER TABLE historical_match_pairs_canonical ADD COLUMN score_version INTEGER;
ALTER TABLE historical_match_pairs_canonical ADD COLUMN score_revision INTEGER;
ALTER TABLE historical_match_pairs_canonical ADD COLUMN score_white INTEGER;
ALTER TABLE historical_match_pairs_canonical ADD COLUMN score_black INTEGER;
ALTER TABLE historical_match_pairs_canonical ADD COLUMN score_host_color TEXT;

CREATE TRIGGER historical_match_scores_invalidate
AFTER UPDATE OF snapshot_json ON historical_match_pairs_canonical
WHEN NEW.score_revision IS NOT NULL AND NEW.score_revision IS OLD.score_revision
BEGIN
  UPDATE historical_match_pairs_canonical
  SET score_version = NULL, score_revision = NULL,
      score_white = NULL, score_black = NULL, score_host_color = NULL
  WHERE invite_id = NEW.invite_id AND match_id = NEW.match_id;
END;
