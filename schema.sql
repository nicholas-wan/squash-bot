CREATE TABLE IF NOT EXISTS settings (
  chat_id INTEGER PRIMARY KEY,
  tz TEXT NOT NULL DEFAULT 'Asia/Singapore',
  board_message_id INTEGER,
  tab_message_id INTEGER,
  -- Local day the board was last redrawn, so relative labels stay true.
  board_day TEXT,
  -- Local month the last balance notice went out.
  nudged_month TEXT
);

CREATE TABLE IF NOT EXISTS bookings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  court TEXT NOT NULL,
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL,
  reminder_at INTEGER NOT NULL,
  reminder_sent INTEGER NOT NULL DEFAULT 0,
  pre_reminder_at INTEGER NOT NULL,
  pre_reminder_sent INTEGER NOT NULL DEFAULT 0,
  capacity INTEGER NOT NULL DEFAULT 3,
  charged INTEGER NOT NULL DEFAULT 0,
  created_by_user_id INTEGER,
  created_by_name TEXT,
  source_text TEXT,
  created_at INTEGER NOT NULL,
  -- 1 when whoever booked it paid and is not charging anyone: never billed.
  free INTEGER NOT NULL DEFAULT 0,
  -- The court's latest group reminder, deleted when the next one posts.
  reminder_message_id INTEGER,
  reminder_generation INTEGER NOT NULL DEFAULT 0,
  reminder_claim_token TEXT,
  pre_reminder_claim_token TEXT,
  screenshot_file_id TEXT,
  screenshot_kind TEXT CHECK (screenshot_kind IN ('photo', 'document')),
  screenshot_chat_id INTEGER,
  creation_token TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_booking_creation ON bookings(creation_token);

-- Who is playing. slug is the stable identity: "u<telegram id>" for anyone who
-- taps a button, "n<name>" for a default player who never does.
CREATE TABLE IF NOT EXISTS booking_players (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL,
  chat_id INTEGER NOT NULL,
  user_id INTEGER,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  added_by_user_id INTEGER,
  -- Seats this row holds: 2 when an admin seated them with an untracked friend,
  -- who costs a slot and a share but has no identity to key a row on.
  heads INTEGER NOT NULL DEFAULT 1,
  reminder_sent INTEGER NOT NULL DEFAULT 0,
  pre_reminder_sent INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE (booking_id, slug)
);

-- Append-only money trail. Positive cents are owed to the organiser, negative
-- cents are payments received.
CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  slug TEXT NOT NULL,
  user_id INTEGER,
  name TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  booking_id INTEGER,
  reason TEXT,
  created_at INTEGER NOT NULL
);

-- Partial bookings waiting for inline-button or ForceReply input. Payload is
-- validated again before a confirmed booking is inserted.
CREATE TABLE IF NOT EXISTS booking_drafts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  user_name TEXT,
  source_text TEXT,
  booking_id INTEGER,
  payload TEXT NOT NULL,
  source_message_id INTEGER,
  wizard_message_id INTEGER,
  wizard_ephemeral INTEGER NOT NULL DEFAULT 0,
  reply_prompt_message_id INTEGER,
  pending_field TEXT,
  created_at INTEGER NOT NULL
);

-- Crops awaiting explicit screenshot verification stay out of the schedule.
CREATE TABLE IF NOT EXISTS receipt_review_crops (
  draft_id INTEGER PRIMARY KEY,
  jpeg BLOB CHECK (length(jpeg) BETWEEN 1 AND 800000),
  expires_at INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS drop_receipt_review AFTER DELETE ON booking_drafts BEGIN
  DELETE FROM receipt_review_crops WHERE draft_id = OLD.id;
END;

-- Reminders are tidied away once their day is over. Telegram cannot list a
-- bot's own messages, so each one is recorded here when it is sent.
CREATE TABLE IF NOT EXISTS sent_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  receiver_user_id INTEGER,
  message_id INTEGER NOT NULL,
  is_ephemeral INTEGER NOT NULL DEFAULT 0,
  delete_after INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  -- Group reminders and private screenshot views link to the court.
  -- Only reminders have a header for roster edits.
  booking_id INTEGER,
  reminder_head TEXT,
  -- Roster triggers advance the revision before Telegram is contacted. A
  -- successful redraw acknowledges its snapshot; newer work stays pending.
  reminder_revision INTEGER NOT NULL DEFAULT 1,
  reminder_synced_revision INTEGER NOT NULL DEFAULT 0,
  reminder_retry_at INTEGER NOT NULL DEFAULT 0,
  reminder_edit_token TEXT,
  reminder_edit_until INTEGER NOT NULL DEFAULT 0,
  -- Owner/generation survive unlinking a moved court's reminder. Phase 2
  -- outranks phase 1 even when Telegram returns their sends out of order.
  reminder_owner_id INTEGER,
  reminder_key TEXT,
  reminder_phase INTEGER NOT NULL DEFAULT 0
);

-- Telegram redelivers an update until the webhook answers 2xx, and a
-- redelivered /debt would be a second ledger row. Every update id is recorded
-- once and kept for a day; a repeat is answered ok and otherwise ignored.
CREATE TABLE IF NOT EXISTS processed_updates (
  update_id INTEGER PRIMARY KEY,
  seen_at INTEGER NOT NULL
);

-- A /debt waiting for the admin who typed it to confirm what it means. The
-- reason is too long for callback data, so the button carries only this id.
-- Pruned whenever that admin drafts another and after a day regardless.
CREATE TABLE IF NOT EXISTS debt_drafts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  actor_id INTEGER NOT NULL,
  slug TEXT NOT NULL,
  user_id INTEGER,
  name TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_processed_updates_seen
  ON processed_updates (seen_at);

-- One row, stamped after each full maintenance pass. The root URL reports its
-- staleness, so any dumb uptime pinger can tell a dead cron from a live bot.
CREATE TABLE IF NOT EXISTS heartbeat (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  beat_at INTEGER NOT NULL
);

-- Per-debtor delivery state makes monthly notices retryable without sending a
-- second copy to people whose first copy already arrived.
CREATE TABLE IF NOT EXISTS monthly_notice_deliveries (
  chat_id INTEGER NOT NULL,
  month TEXT NOT NULL,
  slug TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('sending', 'pending', 'delivered', 'refused')),
  last_attempt_at INTEGER NOT NULL,
  delivered_at INTEGER,
  last_error TEXT,
  PRIMARY KEY (chat_id, month, slug)
);

CREATE TABLE IF NOT EXISTS pending_refreshes (
  chat_id INTEGER PRIMARY KEY,
  board INTEGER NOT NULL DEFAULT 0,
  tab INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS booking_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL,
  chat_id INTEGER NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('added', 'edited', 'deleted', 'imported')),
  actor_user_id INTEGER,
  actor_name TEXT,
  source_text TEXT,
  before_json TEXT,
  after_json TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bookings_board
  ON bookings (chat_id, starts_at);

CREATE INDEX IF NOT EXISTS idx_bookings_reminder
  ON bookings (reminder_sent, reminder_at)
  WHERE reminder_sent = 0;

CREATE INDEX IF NOT EXISTS idx_bookings_pre_reminder
  ON bookings (pre_reminder_sent, pre_reminder_at)
  WHERE pre_reminder_sent = 0;

CREATE INDEX IF NOT EXISTS idx_bookings_cleanup
  ON bookings (ends_at);

CREATE INDEX IF NOT EXISTS idx_booking_drafts_user
  ON booking_drafts (chat_id, user_id, created_at);

CREATE INDEX IF NOT EXISTS idx_booking_audit_chat
  ON booking_audit (chat_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_booking_conflicts
  ON bookings (chat_id, court, starts_at, ends_at);

CREATE INDEX IF NOT EXISTS idx_booking_players_chat
  ON booking_players (chat_id, booking_id, id);

CREATE INDEX IF NOT EXISTS idx_booking_players_reminder
  ON booking_players (booking_id, reminder_sent, pre_reminder_sent);

-- rememberPlayer finds the sender's rows by slug and by id on every update.
CREATE INDEX IF NOT EXISTS idx_booking_players_slug
  ON booking_players (slug);

CREATE INDEX IF NOT EXISTS idx_booking_players_user
  ON booking_players (user_id);

-- One account's rows in time order: balances, the latest name, breakdowns.
CREATE INDEX IF NOT EXISTS idx_ledger_account
  ON ledger (chat_id, slug, created_at, id);

-- Your own tab is found by numeric id, which the slug index cannot serve, so
-- every 🧾 open read the group's whole ledger.
CREATE INDEX IF NOT EXISTS idx_ledger_user
  ON ledger (chat_id, user_id, created_at);

CREATE INDEX IF NOT EXISTS idx_sent_messages_due
  ON sent_messages (delete_after);

CREATE INDEX IF NOT EXISTS idx_monthly_notice_pending
  ON monthly_notice_deliveries (chat_id, month, status, last_attempt_at);

-- The tab-notice check after every update looks a debtor up by slug, which
-- the primary key (chat_id, month, slug) cannot serve.
CREATE INDEX IF NOT EXISTS idx_monthly_notice_slug
  ON monthly_notice_deliveries (chat_id, slug, status);

-- One charge per player per booking, so a retried cleanup cannot double bill.
CREATE UNIQUE INDEX IF NOT EXISTS idx_ledger_booking_slug
  ON ledger (booking_id, slug)
  WHERE booking_id IS NOT NULL;

-- One availability message per group: the earliest upcoming court with a free
-- slot. No foreign key: a cancelled court must leave the message id for cleanup.
CREATE TABLE IF NOT EXISTS availability_notices (
  chat_id INTEGER PRIMARY KEY,
  booking_id INTEGER,
  message_id INTEGER,
  html TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0
);

CREATE TRIGGER IF NOT EXISTS trg_bookings_delete_dependants
AFTER DELETE ON bookings
BEGIN
  DELETE FROM booking_players WHERE booking_id = OLD.id;
  DELETE FROM booking_drafts WHERE booking_id = OLD.id;
END;

CREATE TABLE IF NOT EXISTS maintenance_schedule (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  next_due INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 0,
  config_key TEXT
);
INSERT OR IGNORE INTO maintenance_schedule (id) VALUES (1);
CREATE TRIGGER IF NOT EXISTS schedule_bookings_insert
AFTER INSERT ON bookings BEGIN
  UPDATE maintenance_schedule SET next_due = 0, revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS schedule_bookings_update
AFTER UPDATE ON bookings BEGIN
  UPDATE maintenance_schedule SET next_due = 0, revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS reminder_booking_generation
AFTER UPDATE OF court, starts_at, ends_at, reminder_at, pre_reminder_at ON bookings
WHEN NEW.court IS NOT OLD.court OR NEW.starts_at IS NOT OLD.starts_at OR NEW.ends_at IS NOT OLD.ends_at
  OR NEW.reminder_at IS NOT OLD.reminder_at OR NEW.pre_reminder_at IS NOT OLD.pre_reminder_at BEGIN
  UPDATE bookings SET reminder_generation = OLD.reminder_generation + 1,
    reminder_claim_token = NULL, pre_reminder_claim_token = NULL WHERE id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS schedule_bookings_delete
AFTER DELETE ON bookings BEGIN
  UPDATE maintenance_schedule SET next_due = 0, revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS schedule_booking_players_insert
AFTER INSERT ON booking_players BEGIN
  UPDATE maintenance_schedule SET next_due = 0, revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS schedule_booking_players_update
AFTER UPDATE ON booking_players BEGIN
  UPDATE maintenance_schedule SET next_due = 0, revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS schedule_booking_players_delete
AFTER DELETE ON booking_players BEGIN
  UPDATE maintenance_schedule SET next_due = 0, revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS schedule_booking_drafts_insert
AFTER INSERT ON booking_drafts BEGIN
  UPDATE maintenance_schedule SET next_due = 0, revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS schedule_booking_drafts_update
AFTER UPDATE ON booking_drafts BEGIN
  UPDATE maintenance_schedule SET next_due = 0, revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS schedule_booking_drafts_delete
AFTER DELETE ON booking_drafts BEGIN
  UPDATE maintenance_schedule SET next_due = 0, revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS schedule_sent_messages_insert
AFTER INSERT ON sent_messages BEGIN
  UPDATE maintenance_schedule SET next_due = MIN(next_due, NEW.delete_after), revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS schedule_sent_messages_update
AFTER UPDATE ON sent_messages BEGIN
  UPDATE maintenance_schedule SET next_due = MIN(next_due, NEW.delete_after), revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS schedule_sent_messages_delete
AFTER DELETE ON sent_messages BEGIN
  UPDATE maintenance_schedule SET revision = revision + 1 WHERE id = 1;
END;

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

CREATE TRIGGER IF NOT EXISTS schedule_pending_refreshes_insert
AFTER INSERT ON pending_refreshes BEGIN
  UPDATE maintenance_schedule SET next_due = 0, revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS schedule_pending_refreshes_update
AFTER UPDATE ON pending_refreshes BEGIN
  UPDATE maintenance_schedule SET next_due = 0, revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS schedule_pending_refreshes_delete
AFTER DELETE ON pending_refreshes BEGIN
  UPDATE maintenance_schedule SET next_due = 0, revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS schedule_ledger_insert
AFTER INSERT ON ledger BEGIN
  UPDATE maintenance_schedule SET next_due = 0, revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS schedule_ledger_update
AFTER UPDATE ON ledger BEGIN
  UPDATE maintenance_schedule SET next_due = 0, revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS schedule_ledger_delete
AFTER DELETE ON ledger BEGIN
  UPDATE maintenance_schedule SET next_due = 0, revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS schedule_settings_insert
AFTER INSERT ON settings BEGIN
  UPDATE maintenance_schedule SET next_due = 0, revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS schedule_settings_update
AFTER UPDATE ON settings BEGIN
  UPDATE maintenance_schedule SET next_due = 0, revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS schedule_settings_delete
AFTER DELETE ON settings BEGIN
  UPDATE maintenance_schedule SET next_due = 0, revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS schedule_availability_notices_insert
AFTER INSERT ON availability_notices BEGIN
  UPDATE maintenance_schedule SET next_due = 0, revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS schedule_availability_notices_update
AFTER UPDATE OF booking_id, message_id, html ON availability_notices
WHEN NEW.booking_id IS NOT OLD.booking_id OR NEW.message_id IS NOT OLD.message_id OR NEW.html IS NOT OLD.html BEGIN
  UPDATE maintenance_schedule SET next_due = 0, revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS schedule_availability_notices_delete
AFTER DELETE ON availability_notices BEGIN
  UPDATE maintenance_schedule SET next_due = 0, revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS schedule_monthly_notice_deliveries_insert
AFTER INSERT ON monthly_notice_deliveries BEGIN
  UPDATE maintenance_schedule SET next_due = 0, revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS schedule_monthly_notice_deliveries_update
AFTER UPDATE ON monthly_notice_deliveries BEGIN
  UPDATE maintenance_schedule SET next_due = 0, revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS schedule_monthly_notice_deliveries_delete
AFTER DELETE ON monthly_notice_deliveries BEGIN
  UPDATE maintenance_schedule SET next_due = 0, revision = revision + 1 WHERE id = 1;
END;

-- Usernames are aliases; known Telegram ids are the only canonical ledger keys.
-- An alias is claimed once, never silently reassigned when a username changes.
CREATE TABLE IF NOT EXISTS ledger_identity_aliases (
  chat_id INTEGER NOT NULL,
  slug TEXT NOT NULL,
  -- Zero reserves an ambiguous legacy alias; it must never claim history.
  user_id INTEGER NOT NULL,
  PRIMARY KEY (chat_id, slug)
);

INSERT OR IGNORE INTO ledger_identity_aliases (chat_id, slug, user_id)
SELECT chat_id, slug, CASE WHEN COUNT(DISTINCT user_id) = 1 THEN MIN(user_id) ELSE 0 END FROM ledger
WHERE slug LIKE '@%' AND user_id IS NOT NULL
GROUP BY chat_id, slug;

CREATE TRIGGER IF NOT EXISTS ledger_alias_immutable
BEFORE UPDATE ON ledger_identity_aliases
WHEN NEW.chat_id != OLD.chat_id OR NEW.slug != OLD.slug OR NEW.user_id != OLD.user_id
BEGIN
  SELECT RAISE(ABORT, 'Ledger identity aliases cannot be reassigned');
END;

-- A booking can already hold a charge under both spellings: a legacy @handle
-- seat plus the same person joining by id. Re-keying the handle's row would
-- then hit the one-charge-per-booking index, and the INSERT OR IGNORE that
-- claimed the alias silently skips it, leaving a stray @handle balance that
-- every Clear credits to the id instead. Both heads were billed, so both
-- amounts stay: the handle's row lets go of its booking first, then moves.
CREATE TRIGGER IF NOT EXISTS ledger_alias_claim
AFTER INSERT ON ledger_identity_aliases
WHEN NEW.user_id > 0
BEGIN
  UPDATE ledger SET booking_id = NULL
  WHERE chat_id = NEW.chat_id AND slug = NEW.slug AND user_id IS NULL
    AND booking_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM ledger AS claimed
      WHERE claimed.booking_id = ledger.booking_id AND claimed.slug = 'u' || NEW.user_id);
  UPDATE ledger SET user_id = NEW.user_id, slug = 'u' || NEW.user_id
  WHERE chat_id = NEW.chat_id AND slug = NEW.slug AND user_id IS NULL;
END;

CREATE TRIGGER IF NOT EXISTS ledger_identity_insert
BEFORE INSERT ON ledger
WHEN (NEW.user_id IS NOT NULL AND NEW.slug != 'u' || NEW.user_id)
  OR (NEW.user_id IS NULL AND EXISTS (
    SELECT 1 FROM ledger_identity_aliases WHERE chat_id = NEW.chat_id AND slug = NEW.slug AND user_id > 0
  ))
BEGIN
  INSERT OR IGNORE INTO ledger_identity_aliases (chat_id, slug, user_id)
  SELECT NEW.chat_id, NEW.slug, NEW.user_id WHERE NEW.user_id IS NOT NULL AND NEW.slug LIKE '@%';
  INSERT OR IGNORE INTO ledger
    (chat_id,slug,user_id,name,amount_cents,booking_id,reason,created_at)
  VALUES (NEW.chat_id,
    'u' || COALESCE(NEW.user_id, (SELECT user_id FROM ledger_identity_aliases
      WHERE chat_id = NEW.chat_id AND slug = NEW.slug AND user_id > 0)),
    COALESCE(NEW.user_id, (SELECT user_id FROM ledger_identity_aliases
      WHERE chat_id = NEW.chat_id AND slug = NEW.slug AND user_id > 0)),
    NEW.name,NEW.amount_cents,NEW.booking_id,NEW.reason,NEW.created_at);
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER IF NOT EXISTS ledger_identity_update
AFTER UPDATE OF user_id, slug ON ledger
WHEN (NEW.user_id IS NOT NULL AND NEW.slug != 'u' || NEW.user_id)
  OR (NEW.user_id IS NULL AND EXISTS (
    SELECT 1 FROM ledger_identity_aliases WHERE chat_id = NEW.chat_id AND slug = NEW.slug AND user_id > 0
  ))
BEGIN
  UPDATE ledger SET
    user_id = COALESCE(NEW.user_id, (SELECT user_id FROM ledger_identity_aliases
      WHERE chat_id = NEW.chat_id AND slug = NEW.slug AND user_id > 0)),
    slug = 'u' || COALESCE(NEW.user_id, (SELECT user_id FROM ledger_identity_aliases
      WHERE chat_id = NEW.chat_id AND slug = NEW.slug AND user_id > 0))
  WHERE id = NEW.id;
END;

-- Normalize existing rows without changing their financial contents. A unique
-- booking/slug collision aborts the migration for review rather than dropping money.
UPDATE ledger SET slug = 'u' || user_id
WHERE user_id IS NOT NULL AND slug != 'u' || user_id;
UPDATE ledger SET
  user_id = (SELECT user_id FROM ledger_identity_aliases a
    WHERE a.chat_id = ledger.chat_id AND a.slug = ledger.slug AND a.user_id > 0),
  slug = 'u' || (SELECT user_id FROM ledger_identity_aliases a
    WHERE a.chat_id = ledger.chat_id AND a.slug = ledger.slug AND a.user_id > 0)
WHERE user_id IS NULL AND EXISTS (SELECT 1 FROM ledger_identity_aliases a
  WHERE a.chat_id = ledger.chat_id AND a.slug = ledger.slug AND a.user_id > 0);
-- Durable, actor-bound receipts for reversing one successful Join or Leave.
CREATE TABLE IF NOT EXISTS slot_undos (
  token TEXT PRIMARY KEY,
  booking_id INTEGER NOT NULL,
  chat_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  actor_slug TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('join', 'leave')),
  before_state TEXT NOT NULL,
  after_state TEXT,
  active INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_slot_undos_booking ON slot_undos (booking_id);

-- Pending receipts are captured before their mutation, then activated in the
-- same transaction. Only a later mutation invalidates an active receipt.
CREATE TRIGGER IF NOT EXISTS trg_slot_undos_player_insert AFTER INSERT ON booking_players
BEGIN
  DELETE FROM slot_undos WHERE active = 1 AND booking_id = NEW.booking_id
    AND (user_id = NEW.user_id OR actor_slug = NEW.slug);
END;
CREATE TRIGGER IF NOT EXISTS trg_slot_undos_player_delete AFTER DELETE ON booking_players
BEGIN
  DELETE FROM slot_undos WHERE active = 1 AND booking_id = OLD.booking_id
    AND (user_id = OLD.user_id OR actor_slug = OLD.slug);
END;
CREATE TRIGGER IF NOT EXISTS trg_slot_undos_player_update
AFTER UPDATE OF booking_id, chat_id, user_id, slug, name, added_by_user_id, heads, created_at ON booking_players
WHEN OLD.booking_id IS NOT NEW.booking_id OR OLD.chat_id IS NOT NEW.chat_id
  OR OLD.user_id IS NOT NEW.user_id OR OLD.slug IS NOT NEW.slug OR OLD.name IS NOT NEW.name
  OR OLD.added_by_user_id IS NOT NEW.added_by_user_id OR OLD.heads IS NOT NEW.heads
  OR OLD.created_at IS NOT NEW.created_at
BEGIN
  DELETE FROM slot_undos WHERE active = 1 AND (
    (booking_id = OLD.booking_id AND (user_id = OLD.user_id OR actor_slug = OLD.slug))
    OR (booking_id = NEW.booking_id AND (user_id = NEW.user_id OR actor_slug = NEW.slug))
  );
END;
CREATE TRIGGER IF NOT EXISTS trg_slot_undos_booking_delete AFTER DELETE ON bookings
BEGIN
  DELETE FROM slot_undos WHERE booking_id = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS trg_slot_undos_booking_update
AFTER UPDATE OF chat_id, court, starts_at, ends_at ON bookings
WHEN OLD.chat_id IS NOT NEW.chat_id OR OLD.court IS NOT NEW.court
  OR OLD.starts_at IS NOT NEW.starts_at OR OLD.ends_at IS NOT NEW.ends_at
BEGIN
  DELETE FROM slot_undos WHERE booking_id = OLD.id;
END;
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

-- Only the cropped booking details are retained. Do not select the
-- image with every board, billing and reminder query.
CREATE TABLE IF NOT EXISTS booking_screenshot_crops (
  booking_id INTEGER PRIMARY KEY,
  jpeg BLOB NOT NULL CHECK (length(jpeg) BETWEEN 1 AND 800000)
);
CREATE TRIGGER IF NOT EXISTS drop_booking_crop AFTER DELETE ON bookings BEGIN
  DELETE FROM booking_screenshot_crops WHERE booking_id = OLD.id;
  UPDATE sent_messages SET delete_after = MIN(delete_after, unixepoch() * 1000)
    WHERE booking_id = OLD.id AND is_ephemeral = 1 AND reminder_head IS NULL;
END;
CREATE TRIGGER IF NOT EXISTS detach_booking_crop AFTER UPDATE OF screenshot_file_id ON bookings
WHEN NEW.screenshot_file_id IS NULL AND OLD.screenshot_file_id IS NOT NULL BEGIN
  DELETE FROM booking_screenshot_crops WHERE booking_id = OLD.id;
  UPDATE sent_messages SET delete_after = MIN(delete_after, unixepoch() * 1000)
    WHERE booking_id = OLD.id AND is_ephemeral = 1 AND reminder_head IS NULL;
END;

-- Only a committed move has a proof. Undo consumes its original receipt,
-- so its independent operation id must survive until the booking changes.
CREATE TABLE IF NOT EXISTS slot_move_proofs (
  operation TEXT PRIMARY KEY,
  booking_id INTEGER NOT NULL,
  chat_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  generation INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('joined','left')),
  heads INTEGER NOT NULL,
  undo_token TEXT
);
CREATE INDEX IF NOT EXISTS idx_slot_proofs_booking ON slot_move_proofs(booking_id);
CREATE TRIGGER IF NOT EXISTS drop_slot_proofs AFTER DELETE ON bookings BEGIN
  DELETE FROM slot_move_proofs WHERE booking_id = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS expire_slot_proofs AFTER UPDATE OF chat_id,court,starts_at,ends_at ON bookings
WHEN OLD.chat_id IS NOT NEW.chat_id OR OLD.court IS NOT NEW.court
  OR OLD.starts_at IS NOT NEW.starts_at OR OLD.ends_at IS NOT NEW.ends_at
BEGIN
  DELETE FROM slot_move_proofs WHERE booking_id = OLD.id;
END;

-- A picker can submit more than one court before its first edit lands.
-- Only the winning court edits it. Other courts get separate private receipts.
CREATE TABLE IF NOT EXISTS slot_panel_claims (
  chat_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  panel_id TEXT NOT NULL,
  booking_id INTEGER NOT NULL,
  owner TEXT NOT NULL,
  lease_until INTEGER NOT NULL,
  PRIMARY KEY(chat_id, user_id, panel_id)
);
CREATE TRIGGER IF NOT EXISTS expire_slot_panels AFTER DELETE ON bookings BEGIN
  DELETE FROM slot_panel_claims WHERE booking_id = OLD.id;
END;
