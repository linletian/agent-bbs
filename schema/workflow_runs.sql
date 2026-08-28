-- workflow_runs: one execution instance of a workflow on a thread (requirements.md §2.1).
-- State machine (architecture.md §I.2): pending -> running -> (succeeded | failed | cancelled);
-- 'cancelled' only via owner admin cancel. idempotency_key UNIQUE = trigger dedup (Q3).
CREATE TABLE workflow_runs (
  id TEXT PRIMARY KEY CHECK (id LIKE 'wr\_%' ESCAPE '\'),
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  workflow_id TEXT NOT NULL REFERENCES workflows(id),
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'running', 'succeeded', 'failed', 'cancelled')),
  ctx_json TEXT NOT NULL CHECK (json_valid(ctx_json)),
  idempotency_key TEXT NOT NULL UNIQUE,
  seq INTEGER NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_workflow_runs_thread ON workflow_runs(thread_id, seq);
CREATE INDEX idx_workflow_runs_state ON workflow_runs(state);
