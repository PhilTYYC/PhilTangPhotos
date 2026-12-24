-- One level of collections inside a collection: parent is the outer one's id, '' for an outer one. Names only have to
-- differ within the same parent, so the table is made again (SQLite can't change a UNIQUE rule in place).
CREATE TABLE collections_new (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  name TEXT NOT NULL COLLATE NOCASE,
  created TEXT NOT NULL,
  parent TEXT NOT NULL DEFAULT '',
  UNIQUE (email, parent, name)
);
INSERT INTO collections_new (id, email, name, created) SELECT id, email, name, created FROM collections;
DROP TABLE collections;
ALTER TABLE collections_new RENAME TO collections;
CREATE INDEX collections_parent ON collections(parent) WHERE parent <> '';
