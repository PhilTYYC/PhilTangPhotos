-- Organization a visitor belongs to (school, team, club…), set by the admin in the Visitors table.
ALTER TABLE visitors ADD COLUMN organization TEXT;
