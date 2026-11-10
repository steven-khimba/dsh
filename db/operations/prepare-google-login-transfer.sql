CREATE TABLE IF NOT EXISTS google_login_transfers (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  email TEXT NOT NULL UNIQUE CHECK(email LIKE '%@gmail.com'),
  expires_at INTEGER NOT NULL
);
