CREATE TABLE IF NOT EXISTS organisation_logos (
  organisation_id TEXT PRIMARY KEY REFERENCES organisations(id) ON DELETE CASCADE,
  version TEXT NOT NULL,
  image BLOB NOT NULL CHECK(length(image) BETWEEN 1 AND 262144)
);
