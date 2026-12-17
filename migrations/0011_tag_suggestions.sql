-- Suggested teams in the photo viewer use each person's most recent tags.
CREATE INDEX tags_email ON tags(email, created);
