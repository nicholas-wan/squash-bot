CREATE TABLE IF NOT EXISTS private_notice_retries (
  id TEXT PRIMARY KEY,
  booking_id INTEGER NOT NULL,
  chat_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  actor_id INTEGER NOT NULL,
  actor_key TEXT NOT NULL DEFAULT '',
  actor_revision INTEGER NOT NULL DEFAULT 0,
  allow_absent INTEGER NOT NULL DEFAULT 0,
  booking_key TEXT NOT NULL,
  payload TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  claim_token TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  outcome TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_private_notice_due ON private_notice_retries (state, next_attempt_at);
CREATE TRIGGER IF NOT EXISTS schedule_private_notice_insert AFTER INSERT ON private_notice_retries
BEGIN
  UPDATE maintenance_schedule SET next_due = 0, revision = revision + 1 WHERE id = 1;
END;

-- A recipient's unrelated roster change must not invalidate another actor's
-- event. These versions fence only the player whose action is being reported.
CREATE TABLE IF NOT EXISTS private_notice_actor_versions (
  booking_id INTEGER NOT NULL,
  actor_key TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (booking_id, actor_key)
);
CREATE TRIGGER IF NOT EXISTS private_notice_actor_insert AFTER INSERT ON booking_players
BEGIN
  INSERT INTO private_notice_actor_versions (booking_id, actor_key, revision)
    VALUES (NEW.booking_id, CASE WHEN NEW.user_id IS NOT NULL THEN 'u' || NEW.user_id ELSE 's' || NEW.slug END, 1)
    ON CONFLICT (booking_id, actor_key) DO UPDATE SET revision = revision + 1;
END;
CREATE TRIGGER IF NOT EXISTS private_notice_actor_delete AFTER DELETE ON booking_players
BEGIN
  INSERT INTO private_notice_actor_versions (booking_id, actor_key, revision)
    VALUES (OLD.booking_id, CASE WHEN OLD.user_id IS NOT NULL THEN 'u' || OLD.user_id ELSE 's' || OLD.slug END, 1)
    ON CONFLICT (booking_id, actor_key) DO UPDATE SET revision = revision + 1;
END;
CREATE TRIGGER IF NOT EXISTS private_notice_actor_update
AFTER UPDATE OF booking_id, user_id, slug, name, heads ON booking_players
WHEN OLD.booking_id IS NOT NEW.booking_id OR OLD.user_id IS NOT NEW.user_id
  OR OLD.slug IS NOT NEW.slug OR OLD.name IS NOT NEW.name OR OLD.heads IS NOT NEW.heads
BEGIN
  INSERT INTO private_notice_actor_versions (booking_id, actor_key, revision)
    VALUES (OLD.booking_id, CASE WHEN OLD.user_id IS NOT NULL THEN 'u' || OLD.user_id ELSE 's' || OLD.slug END, 1)
    ON CONFLICT (booking_id, actor_key) DO UPDATE SET revision = revision + 1;
  INSERT INTO private_notice_actor_versions (booking_id, actor_key, revision)
    SELECT NEW.booking_id, CASE WHEN NEW.user_id IS NOT NULL THEN 'u' || NEW.user_id ELSE 's' || NEW.slug END, 1
    WHERE OLD.booking_id IS NOT NEW.booking_id OR OLD.user_id IS NOT NEW.user_id OR OLD.slug IS NOT NEW.slug
    ON CONFLICT (booking_id, actor_key) DO UPDATE SET revision = revision + 1;
END;
CREATE TRIGGER IF NOT EXISTS private_notice_actor_changed AFTER UPDATE ON private_notice_actor_versions
BEGIN
  UPDATE private_notice_retries SET state = 'done', outcome = 'obsolete'
    WHERE booking_id = NEW.booking_id AND actor_key = NEW.actor_key
      AND actor_revision <> NEW.revision AND state = 'pending';
END;
CREATE TRIGGER IF NOT EXISTS private_notice_actor_created AFTER INSERT ON private_notice_actor_versions
BEGIN
  UPDATE private_notice_retries SET state = 'done', outcome = 'obsolete'
    WHERE booking_id = NEW.booking_id AND actor_key = NEW.actor_key
      AND actor_revision <> NEW.revision AND state = 'pending';
END;
CREATE TRIGGER IF NOT EXISTS private_notice_actor_booking_delete AFTER DELETE ON bookings
BEGIN
  DELETE FROM private_notice_actor_versions WHERE booking_id = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS schedule_private_notice_update
AFTER UPDATE OF state, next_attempt_at, lease_until ON private_notice_retries
BEGIN
  UPDATE maintenance_schedule SET next_due = 0, revision = revision + 1 WHERE id = 1;
END;
