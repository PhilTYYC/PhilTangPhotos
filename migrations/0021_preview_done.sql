-- "Make previews": albums whose folders all had their previews at the last check, so the page can skip them next time
-- (src/maker.js). folders: JSON, one item per folder with its counts and sizes. folder: ignored once the album points elsewhere.
CREATE TABLE preview_done (
  link_id TEXT PRIMARY KEY,
  folder  TEXT NOT NULL,
  folders TEXT NOT NULL,
  checked TEXT NOT NULL
);
