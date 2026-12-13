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
