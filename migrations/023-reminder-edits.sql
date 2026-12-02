-- A court's reminder is rewritten when somebody joins or leaves after it went
-- out, rather than a second one being sent. The reminder's row in the cleanup
-- list names its court and keeps the part of the message above the roster, so
-- the roster line can be redrawn under it. The row goes when the reminder is
-- deleted, by the next reminder or at the court's end, and the link with it.
-- No index: the table only holds messages waiting to be deleted, a few dozen
-- rows at most, and an index in schema.sql would fail `db:init` on a database
-- this has not reached yet.
ALTER TABLE sent_messages ADD COLUMN booking_id INTEGER;
ALTER TABLE sent_messages ADD COLUMN reminder_head TEXT;
