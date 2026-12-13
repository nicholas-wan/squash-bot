-- Crops awaiting explicit screenshot verification stay out of the schedule.
CREATE TABLE IF NOT EXISTS receipt_review_crops (
  draft_id INTEGER PRIMARY KEY,
  jpeg BLOB CHECK (length(jpeg) BETWEEN 1 AND 800000),
  expires_at INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS drop_receipt_review AFTER DELETE ON booking_drafts BEGIN
  DELETE FROM receipt_review_crops WHERE draft_id = OLD.id;
END;
