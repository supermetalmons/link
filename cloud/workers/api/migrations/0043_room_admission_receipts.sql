CREATE TABLE application_room_admission_receipts (
  operation_id TEXT PRIMARY KEY NOT NULL CHECK (length(operation_id) BETWEEN 1 AND 256),
  parent_operation_id TEXT NOT NULL CHECK (length(parent_operation_id) BETWEEN 1 AND 256)
) STRICT, WITHOUT ROWID;
