-- workflows: automation playbooks mounted on threads (requirements.md §2.1 Workflow).
-- dag_json shape per v1.0-plan 决-9/10 + 附录 A: { version, trigger[], steps[{ id, action,
-- agent_kind, depends_on[], input_from?, output_schema? }] }.
-- built_in rows are re-seeded idempotently on boot (决-8); user rows (built_in=0) are never touched.
CREATE TABLE workflows (
  id TEXT PRIMARY KEY CHECK (id LIKE 'wf\_%' ESCAPE '\'),
  name TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  dag_json TEXT NOT NULL CHECK (json_valid(dag_json)),
  built_in INTEGER NOT NULL DEFAULT 0 CHECK (built_in IN (0, 1)),
  created_at INTEGER NOT NULL
) STRICT;
