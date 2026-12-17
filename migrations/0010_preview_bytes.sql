-- Stored previews are now limited by total size as well as count, so keep a running byte total next to the count.
ALTER TABLE thumb_stats ADD COLUMN bytes INTEGER NOT NULL DEFAULT 0;
UPDATE thumb_stats SET n = (SELECT COUNT(*) FROM thumbs), bytes = (SELECT COALESCE(SUM(size), 0) FROM thumbs) WHERE id = 1;
