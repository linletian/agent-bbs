-- roles: specialized identities instantiated only by workflow steps (requirements.md §3.4).
-- preferred_kinds is advisory (假设清单); dispatch pins agent_kind at the dag step (Q1).
CREATE TABLE roles (
  id TEXT PRIMARY KEY CHECK (id LIKE 'role\_%' ESCAPE '\'),
  name TEXT NOT NULL UNIQUE,
  system_prompt TEXT NOT NULL,
  preferred_kinds TEXT NOT NULL CHECK (json_valid(preferred_kinds)),
  built_in INTEGER NOT NULL DEFAULT 0 CHECK (built_in IN (0, 1)),
  created_at INTEGER NOT NULL
) STRICT;
