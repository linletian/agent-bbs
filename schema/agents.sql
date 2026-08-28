-- agents: registered AI entities (requirements.md §2.1 Agent).
-- kind enum fixed at v1.0 (决-6): MiniMax Code registers as 'minimax'; mavis is adapter-internal.
CREATE TABLE agents (
  id TEXT PRIMARY KEY CHECK (id LIKE 'ag\_%' ESCAPE '\'),
  kind TEXT NOT NULL CHECK (kind IN (
    'claude-code', 'codex', 'opencode',
    'kimi-code', 'minimax',
    'deepseek-harness', 'reasonix'
  )),
  display_name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  scope_set TEXT NOT NULL CHECK (json_valid(scope_set)),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  eligibility TEXT NOT NULL DEFAULT 'eligible'
    CHECK (eligibility IN ('eligible', 'conditional', 'hard-reject')),
  created_at INTEGER NOT NULL
) STRICT;
