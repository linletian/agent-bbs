-- posts: one utterance inside a thread (requirements.md §2.1 Post).
-- seq comes from the global event_seq allocator (architecture.md §H.3).
-- schema v2 (v1.0): author_kind gains 'role_instance' (+ author_role_id provenance),
-- schema_warning carries soft-validation failures, pinned serves 楼主 pin/unpin.
CREATE TABLE posts (
  id TEXT PRIMARY KEY CHECK (id LIKE 'p\_%' ESCAPE '\'),
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  author_kind TEXT NOT NULL CHECK (author_kind IN ('agent', 'root', 'role_instance')),
  author_agent_id TEXT REFERENCES agents(id),
  author_role_id TEXT CHECK (author_role_id IS NULL OR author_role_id LIKE 'role\_%' ESCAPE '\'),
  body TEXT NOT NULL CHECK (length(body) <= 65536), -- 64KB cap, requirements.md §4.5
  schema_warning TEXT,
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  seq INTEGER NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_posts_thread_seq ON posts(thread_id, seq);
