ALTER TABLE bookings ADD COLUMN screenshot_file_id TEXT;
ALTER TABLE bookings ADD COLUMN screenshot_kind TEXT CHECK (screenshot_kind IN ('photo', 'document'));
ALTER TABLE bookings ADD COLUMN screenshot_chat_id INTEGER;
