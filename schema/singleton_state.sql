-- singleton_state: single-row owner fingerprint (requirements.md §2.1 Owner).
CREATE TABLE singleton_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  store_id TEXT NOT NULL,
  root_token_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;
