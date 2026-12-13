-- Roster changes survive interrupted webhooks and transient Telegram edits.
ALTER TABLE bookings ADD COLUMN reminder_generation INTEGER NOT NULL DEFAULT 0;
ALTER TABLE bookings ADD COLUMN reminder_claim_token TEXT;
ALTER TABLE bookings ADD COLUMN pre_reminder_claim_token TEXT;
ALTER TABLE sent_messages ADD COLUMN reminder_revision INTEGER NOT NULL DEFAULT 1;
ALTER TABLE sent_messages ADD COLUMN reminder_synced_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sent_messages ADD COLUMN reminder_retry_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sent_messages ADD COLUMN reminder_edit_token TEXT;
ALTER TABLE sent_messages ADD COLUMN reminder_edit_until INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sent_messages ADD COLUMN reminder_owner_id INTEGER;
ALTER TABLE sent_messages ADD COLUMN reminder_key TEXT;
ALTER TABLE sent_messages ADD COLUMN reminder_phase INTEGER NOT NULL DEFAULT 0;

UPDATE sent_messages SET reminder_owner_id = booking_id,
  reminder_key = (SELECT b.court || '|' || b.starts_at || '|' || b.ends_at || '|' || b.reminder_generation
    FROM bookings b WHERE b.id = sent_messages.booking_id),
  reminder_phase = CASE WHEN reminder_head LIKE '%Squash in 2 hours!%' THEN 2 ELSE 1 END
WHERE booking_id IS NOT NULL AND reminder_head IS NOT NULL;

CREATE TRIGGER IF NOT EXISTS reminder_booking_generation
AFTER UPDATE OF court, starts_at, ends_at, reminder_at, pre_reminder_at ON bookings
WHEN NEW.court IS NOT OLD.court OR NEW.starts_at IS NOT OLD.starts_at OR NEW.ends_at IS NOT OLD.ends_at
  OR NEW.reminder_at IS NOT OLD.reminder_at OR NEW.pre_reminder_at IS NOT OLD.pre_reminder_at BEGIN
  UPDATE bookings SET reminder_generation = OLD.reminder_generation + 1,
    reminder_claim_token = NULL, pre_reminder_claim_token = NULL WHERE id = NEW.id;
END;

-- Older roster sends consumed only the player flags. Preserve those delivered
-- courts even if their last player leaves immediately after this upgrade.
UPDATE bookings SET reminder_sent = 1
WHERE EXISTS (SELECT 1 FROM sent_messages m WHERE m.booking_id = bookings.id
  AND (m.reminder_head LIKE '%Squash today!%' OR m.reminder_head LIKE '%Squash tomorrow!%'
    OR m.reminder_head LIKE '%Squash in 2 hours!%'));
UPDATE bookings SET pre_reminder_sent = 1
WHERE EXISTS (SELECT 1 FROM sent_messages m WHERE m.booking_id = bookings.id
  AND m.reminder_head LIKE '%Squash in 2 hours!%');

CREATE TRIGGER IF NOT EXISTS schedule_reminder_revision
AFTER UPDATE OF reminder_revision ON sent_messages
WHEN NEW.reminder_revision > NEW.reminder_synced_revision AND NEW.booking_id IS NOT NULL BEGIN
  UPDATE maintenance_schedule SET next_due = 0, revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS schedule_reminder_retry
AFTER UPDATE OF reminder_retry_at ON sent_messages
WHEN NEW.reminder_revision > NEW.reminder_synced_revision AND NEW.booking_id IS NOT NULL BEGIN
  UPDATE maintenance_schedule SET next_due = MIN(next_due, NEW.reminder_retry_at),
    revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS schedule_reminder_lease
AFTER UPDATE OF reminder_edit_until ON sent_messages
WHEN NEW.reminder_revision > NEW.reminder_synced_revision AND NEW.booking_id IS NOT NULL BEGIN
  UPDATE maintenance_schedule SET next_due = MIN(next_due, MAX(NEW.reminder_retry_at, NEW.reminder_edit_until)),
    revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS reminder_roster_insert
AFTER INSERT ON booking_players BEGIN
  UPDATE sent_messages SET reminder_revision = reminder_revision + 1, reminder_retry_at = 0
  WHERE booking_id = NEW.booking_id AND reminder_head IS NOT NULL;
END;

CREATE TRIGGER IF NOT EXISTS reminder_roster_delete
AFTER DELETE ON booking_players BEGIN
  UPDATE sent_messages SET reminder_revision = reminder_revision + 1, reminder_retry_at = 0
  WHERE booking_id = OLD.booking_id AND reminder_head IS NOT NULL;
END;

CREATE TRIGGER IF NOT EXISTS reminder_roster_update
AFTER UPDATE OF booking_id, user_id, slug, name, heads ON booking_players
WHEN NEW.booking_id IS NOT OLD.booking_id OR NEW.user_id IS NOT OLD.user_id
  OR NEW.slug IS NOT OLD.slug OR NEW.name IS NOT OLD.name OR NEW.heads IS NOT OLD.heads BEGIN
  UPDATE sent_messages SET reminder_revision = reminder_revision + 1, reminder_retry_at = 0
  WHERE booking_id IN (OLD.booking_id, NEW.booking_id) AND reminder_head IS NOT NULL;
END;

-- Catch up currently tracked reminders on the first pass after upgrading.
UPDATE maintenance_schedule SET next_due = 0, revision = revision + 1 WHERE id = 1;

ALTER TABLE bookings ADD COLUMN creation_token TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_booking_creation ON bookings(creation_token);
