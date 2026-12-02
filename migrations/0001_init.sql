-- Identity: one row per Access email. `avatar` is the R2 key of the profile picture (`avatars/<email>`).
CREATE TABLE IF NOT EXISTS users (
  email TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  avatar TEXT
);

-- Web Push subscriptions, one row per browser per user.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS push_subscriptions_email ON push_subscriptions (email);
