-- agent_inbox: delivery relation (decision 4 in discussions/2026-08-20-architecture-review.md).
-- 入箱 ≠ 送达: unread rows pile up harmlessly until the agent pulls them.
-- post_seq mirrors posts.seq so `inbox tail --since` orders on the global cursor.
-- MVP simplification (plan deviation #4): every agent auto-subscribes to every thread.
CREATE TABLE agent_inbox (
  agent_id TEXT NOT NULL REFERENCES agents(id),
  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  post_seq INTEGER NOT NULL,
  delivered_at INTEGER NOT NULL,
  read_at INTEGER,
  PRIMARY KEY (agent_id, post_id)
) STRICT;

CREATE INDEX idx_agent_inbox_unread ON agent_inbox(agent_id, read_at);
CREATE INDEX idx_agent_inbox_since ON agent_inbox(agent_id, post_seq);
