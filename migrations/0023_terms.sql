-- Terms of use (src/terms.js). terms_versions: the exact words of every version visitors could agree to.
-- terms_agreed: who agreed to which version and when; by email, so it counts on every device.
CREATE TABLE terms_versions (
  version INTEGER PRIMARY KEY,
  html    TEXT NOT NULL,
  created TEXT NOT NULL
);
CREATE TABLE terms_agreed (
  email   TEXT NOT NULL,
  version INTEGER NOT NULL,
  t       TEXT NOT NULL,
  PRIMARY KEY (email, version)
);
