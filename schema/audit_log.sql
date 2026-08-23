-- audit_log: append-only, single entry point (requirements.md §0.3, architecture.md §J).
-- payload_snapshot is mandatory; failed operations are audited too (result LIKE 'error:%').
-- Double guard: triggers below + application code has no UPDATE/DELETE path.
CREATE TABLE audit_log (
  seq INTEGER PRIMARY KEY,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  payload_snapshot TEXT NOT NULL CHECK (json_valid(payload_snapshot)),
  result TEXT NOT NULL CHECK (result = 'ok' OR result LIKE 'error:%'),
  error TEXT
) STRICT;

CREATE INDEX idx_audit_actor_seq ON audit_log(actor, seq);
CREATE INDEX idx_audit_action ON audit_log(action);

CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only: UPDATE denied');
END;

CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only: DELETE denied');
END;
