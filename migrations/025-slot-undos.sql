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
