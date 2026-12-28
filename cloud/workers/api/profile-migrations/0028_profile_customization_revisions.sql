ALTER TABLE profile_records_canonical ADD COLUMN customization_revisions_json TEXT
CHECK (customization_revisions_json IS NULL OR (
  json_valid(customization_revisions_json) AND json_type(customization_revisions_json) = 'object'
));
