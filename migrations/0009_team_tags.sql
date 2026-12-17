-- Team tags on single files, added by visitors (and the admin) in albums with three or more teams.
-- Albums with one or two teams are not stored here: all their files count as tagged with the album's teams.
CREATE TABLE tags (
  link_id TEXT NOT NULL,
  path TEXT NOT NULL,
  team TEXT NOT NULL,
  email TEXT NOT NULL,          -- who added it ('admin' for the site owner)
  name TEXT NOT NULL,           -- the file's details, so the tagged-photos view needs no Dropbox listing
  kind TEXT NOT NULL,
  size INTEGER,
  rev TEXT,
  created TEXT NOT NULL,
  PRIMARY KEY (link_id, path, team)
);
CREATE INDEX tags_team ON tags(team, created);
CREATE INDEX tags_created ON tags(created);

-- Teams the admin added by typing a new name while tagging (album teams are listed from the albums themselves).
CREATE TABLE teams (
  name TEXT PRIMARY KEY COLLATE NOCASE,
  created TEXT NOT NULL
);

-- How many files carry each team, kept up to date as tags are added and removed.
CREATE TABLE tag_counts (
  team TEXT PRIMARY KEY,
  n INTEGER NOT NULL DEFAULT 0
);

-- Extra detail for an activity entry (e.g. the team that was tagged).
ALTER TABLE activity ADD COLUMN detail TEXT;
