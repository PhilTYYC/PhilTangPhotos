-- Watermarked previews kept in R2 (binding THUMBS), capped in number.
-- When over the cap, the least-viewed are removed first (ties: the one unused longest goes first).
CREATE TABLE thumbs (
  key       TEXT PRIMARY KEY,          -- same key as the edge cache: link, path, size, file rev, watermark version
  size      INTEGER NOT NULL,          -- bytes
  created   INTEGER NOT NULL,          -- ms since epoch
  last_used INTEGER NOT NULL,
  hits      INTEGER NOT NULL DEFAULT 1 -- times it was served (from the edge cache, R2 or freshly made)
);
CREATE INDEX thumbs_evict ON thumbs(hits, last_used);

-- How many rows `thumbs` has, so the cap check doesn't count 40,000 rows each time.
CREATE TABLE thumb_stats (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  n  INTEGER NOT NULL
);
INSERT INTO thumb_stats (id, n) VALUES (1, 0);
