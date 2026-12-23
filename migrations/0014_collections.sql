-- Premium: named lists of files next to Favorites. email is the visitor's address, or 'admin' for the site owner.
CREATE TABLE collections (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  name TEXT NOT NULL COLLATE NOCASE,
  created TEXT NOT NULL,
  UNIQUE (email, name)
);
CREATE TABLE collection_items (
  collection_id TEXT NOT NULL,
  link_id TEXT NOT NULL,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  size INTEGER,
  rev TEXT,
  created TEXT NOT NULL,
  PRIMARY KEY (collection_id, link_id, path)
);
-- Premium: photo editor settings saved under a name.
CREATE TABLE looks (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  name TEXT NOT NULL COLLATE NOCASE,
  data TEXT NOT NULL,
  created TEXT NOT NULL,
  UNIQUE (email, name)
);
