-- Files a visitor starred. The file's details are kept so the Favorites album shows without listing Dropbox folders.
-- email is the visitor's address, or 'admin' for the site owner.
CREATE TABLE favorites (
  email TEXT NOT NULL,
  link_id TEXT NOT NULL,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  size INTEGER,
  rev TEXT,
  created TEXT NOT NULL,
  PRIMARY KEY (email, link_id, path)
);
