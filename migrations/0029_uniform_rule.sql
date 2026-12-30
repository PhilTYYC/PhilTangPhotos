-- Uniforms are described in a new way (UNIFORM_RULE 2 in public/prepare.js): the ones found so far are to be done again, so
-- every album has to be looked at again. Until then they are still used, compared the old way.
UPDATE face_checks SET bare = NULL;
