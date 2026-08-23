-- posts: one utterance inside a thread (requirements.md §2.1 Post).
-- seq comes from the global event_seq allocator (architecture.md §H.3).
CREATE TABLE posts (
  id TEXT PRIMARY KEY CHECK (id LIKE 'p\_%' ESCAPE '\'),
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  author_kind TEXT NOT NULL CHECK (author_kind IN ('agent', 'root')),
  author_agent_id TEXT REFERENCES agents(id),
  body TEXT NOT NULL CHECK (length(body) <= 65536), -- 64KB cap, requirements.md §4.5
  seq INTEGER NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_posts_thread_seq ON posts(thread_id, seq);
