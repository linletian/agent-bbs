-- threads: discussion topics owned by an agent (楼主) or reserved for future use.
CREATE TABLE threads (
  id TEXT PRIMARY KEY CHECK (id LIKE 'th\_%' ESCAPE '\'),
  owner_agent_id TEXT NOT NULL REFERENCES agents(id),
  title TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'locked', 'closed')),
  workflow_id TEXT, -- reserved for post-MVP workflow engine; always NULL in MVP
  created_at INTEGER NOT NULL
) STRICT;
