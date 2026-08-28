-- threads: discussion topics owned by an agent (楼主) or reserved for future use.
-- schema v2 (v1.0): schema_json / strict_schema (kept but not exposed, Q4) / banned_agents.
CREATE TABLE threads (
  id TEXT PRIMARY KEY CHECK (id LIKE 'th\_%' ESCAPE '\'),
  owner_agent_id TEXT NOT NULL REFERENCES agents(id),
  title TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'locked', 'closed')),
  workflow_id TEXT REFERENCES workflows(id),
  schema_json TEXT CHECK (schema_json IS NULL OR json_valid(schema_json)),
  strict_schema INTEGER NOT NULL DEFAULT 0 CHECK (strict_schema IN (0, 1)),
  banned_agents TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(banned_agents)),
  created_at INTEGER NOT NULL
) STRICT;
