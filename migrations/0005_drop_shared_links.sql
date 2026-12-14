-- Albums now always use a Dropbox folder: drop the old shared-link fields.
UPDATE links SET data = json_remove(data, '$.url', '$.linkPasswordEnc')
WHERE json_extract(data, '$.url') IS NOT NULL OR json_extract(data, '$.linkPasswordEnc') IS NOT NULL;
