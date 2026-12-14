-- A visitor can belong to several organizations (like an album's teams): a JSON array of names.
-- The single organization set so far becomes the first item of the list.
ALTER TABLE visitors ADD COLUMN organizations TEXT;
UPDATE visitors SET organizations = json_array(organization) WHERE organization IS NOT NULL AND organization != '';
ALTER TABLE visitors DROP COLUMN organization;
