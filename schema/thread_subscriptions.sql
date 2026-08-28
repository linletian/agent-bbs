-- thread_subscriptions: subscription relation driving inbox fan-out (决-7, architecture.md §D.3).
-- 楼主 auto-subscribes on thread create; agents subscribe/unsubscribe themselves;
-- ban implies unsubscribe; closed threads refuse NEW subscriptions but keep existing ones.
CREATE TABLE thread_subscriptions (
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  created_seq INTEGER NOT NULL,
  PRIMARY KEY (thread_id, agent_id)
) STRICT;

CREATE INDEX idx_thread_subscriptions_agent ON thread_subscriptions(agent_id, created_seq);
