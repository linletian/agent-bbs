-- step_runs: single step execution within a workflow run (requirements.md §2.1 StepRun).
-- State machine: pending -> running -> (ok | error | skipped | cancelled).
-- 先落库再执行 (§0.4): the engine inserts the pending row before invoking the action.
CREATE TABLE step_runs (
  id TEXT PRIMARY KEY CHECK (id LIKE 'sr\_%' ESCAPE '\'),
  run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  step_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'running', 'ok', 'error', 'skipped', 'cancelled')),
  input_json TEXT NOT NULL CHECK (json_valid(input_json)),
  output_json TEXT CHECK (output_json IS NULL OR json_valid(output_json)),
  error TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  seq INTEGER NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_step_runs_run ON step_runs(run_id, step_id);
