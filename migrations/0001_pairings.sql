-- A Tokio install's token (its SHA-256 in hex) and the Roblox user it's paired to.
CREATE TABLE pairings (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

-- Pairing tries per token and per IP (both hashed) in each hour since the epoch.
CREATE TABLE pair_tries (
  key TEXT NOT NULL,
  hour INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (key, hour)
);
