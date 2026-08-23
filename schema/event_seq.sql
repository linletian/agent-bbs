-- event_seq: global monotonic sequence allocator (architecture.md §H.3).
-- Every business write (posts) and audit-only event takes seq = INSERT ... RETURNING id.
CREATE TABLE event_seq (
  id INTEGER PRIMARY KEY AUTOINCREMENT
) STRICT;
