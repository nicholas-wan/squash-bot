import {
  chatRole, chatRosters, clearRoster, defaultCapacity, DEFAULT_CAPACITY, identity, isChatAdmin,
  isHouseholdPlayer, knownPlayers, matchesPlayer, MAX_CAPACITY, openBooking, ownerIdentity,
  ownerName, ownerRow, rosterFor, initialSeats,
} from './players.js';
import {
  compactTimeRange, courtName, playerHeads, playerTags, rosterHeads, shortClock,
  shortCourtName, shortDate,
} from './format.js';
export { formatCountdown } from './format.js';
import { DIRECT_MESSAGE, SCREENSHOT_VIEW, allowedChats, boardChats, dataChatId, reachableChat, sharingData } from './scope.js';
import {
  getTimezone, pinnedIds, tabNoticeFallbackDay, tabNoticeThresholdCents, updatePinnedMessage,
} from './settings.js';
import { breakdownLines, chargeBooking, tabBalances, updateTab } from './tab.js';
import { dateFormatter, formatDate, formatTime, localParts, zonedEpoch } from './time.js';
import { queuePinnedRefresh } from './refresh-queue.js';
import { serializedRedraw } from './redraw-queue.js';
import { miniAppLink } from './miniapp-link.js';
import { retryPrivateNotices } from './private-notices.js';
import {
  actorRevisionStatement, currentPanelMove, privateNoticeActorKey, queuePrivateNotice,
  recoverRosterNoticeBurst, rosterNoticeId,
} from './private-notices.js';
import { maintainAnnouncements, syncAnnouncements } from './announcements.js';
import {
  DELETE_SETTLED, deleteEphemeralMessage, deleteMessage, editMessage, editReplyMarkup, escapeHtml,
  OK_MARKUP, removePublicCopy, sendMessage,
} from './telegram.js';

export { getTimezone, tabNoticeThresholdCents };

function actorName(from) {
  return from ? identity(from).name : null;
}

function bookingSnapshot(booking) {
  return {
    court: String(booking.court),
    startsAt: booking.startsAt ?? booking.starts_at,
    endsAt: booking.endsAt ?? booking.ends_at,
    reminderAt: booking.reminderAt ?? booking.reminder_at,
    // Without it the trail cannot answer what the person originally asked for.
    sourceText: booking.sourceText ?? booking.source_text ?? null,
  };
}

async function recordAudit(
  env, bookingId, chatId, action, from, sourceText, before = null, after = null
) {
  await auditStatement(env, bookingId, chatId, action, from, sourceText, before, after).run();
}

function auditStatement(
  env, bookingId, chatId, action, from, sourceText, before = null, after = null,
  { requireBooking = false, requireState = null } = {}
) {
  const sql = requireState
    ? `INSERT INTO booking_audit
        (booking_id, chat_id, action, actor_user_id, actor_name, source_text,
         before_json, after_json, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE EXISTS (
         SELECT 1 FROM bookings
         WHERE id = ? AND chat_id = ? AND court = ?
           AND starts_at = ? AND ends_at = ? AND reminder_at = ?
       )`
    : requireBooking
    ? `INSERT INTO booking_audit
        (booking_id, chat_id, action, actor_user_id, actor_name, source_text,
         before_json, after_json, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM bookings WHERE id = ? AND chat_id = ?)`
    : `INSERT INTO booking_audit
        (booking_id, chat_id, action, actor_user_id, actor_name, source_text,
         before_json, after_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`;
  const args = [
    bookingId, dataChatId(env, chatId), action, from && from.id || null, actorName(from),
    sourceText || null, before ? JSON.stringify(bookingSnapshot(before)) : null,
    after ? JSON.stringify(bookingSnapshot(after)) : null, Date.now(),
  ];
  if (requireState) {
    args.push(
      bookingId, dataChatId(env, chatId), String(requireState.court),
      requireState.startsAt, requireState.endsAt, requireState.reminderAt
    );
  } else if (requireBooking) {
    args.push(bookingId, dataChatId(env, chatId));
  }
  return env.DB.prepare(sql).bind(...args);
}

export class BookingConflictError extends Error {
  constructor(conflicts) {
    super('That court overlaps an existing booking.');
    this.conflicts = conflicts;
  }
}

export async function findBookingConflicts(
  env, chatId, booking, excludeBookingId = null
) {
  const query = excludeBookingId == null
    ? `SELECT id, court, starts_at, ends_at FROM bookings
       WHERE chat_id = ? AND LOWER(TRIM(court)) = LOWER(TRIM(?))
         AND starts_at < ? AND ends_at > ?
       ORDER BY starts_at`
    : `SELECT id, court, starts_at, ends_at FROM bookings
       WHERE chat_id = ? AND LOWER(TRIM(court)) = LOWER(TRIM(?))
         AND starts_at < ? AND ends_at > ? AND id != ?
       ORDER BY starts_at`;
  const args = [dataChatId(env, chatId), String(booking.court), booking.endsAt, booking.startsAt];
  if (excludeBookingId != null) args.push(excludeBookingId);
  return (await env.DB.prepare(query).bind(...args).all()).results;
}

// The booker's receipt stays private; availability has its own group message.
async function confirmToBooker(env, chatId, bookingId, booking, capacity, from, {
  callbackQueryId, hasScreenshot, screenshotNote,
}) {
  if (!from || !from.id) return;
  const tz = await getTimezone(env, chatId);
  const startsAt = booking.startsAt ?? booking.starts_at;
  const roster = await rosterFor(env, bookingId);
  // If OK is never tapped it still clears itself when the court ends, as the
  // reminder does, and a receipt Telegram could not keep private is removed
  // rather than left up. Until 14 Dec 2026 it waited for midnight: two hours of
  // Cancel and View screenshot buttons for a court already played and gone,
  // and a delete sent while the booker's phone was asleep, which Telegram does
  // not promise to deliver to it later.
  const html = receiptHtml(booking, roster, capacity, tz);
  const note = screenshotNote ? `\n${escapeHtml(screenshotNote)}` : '';
  const endsAt = booking.endsAt ?? booking.ends_at;
  await sendPrivately(env, chatId, html + note, from.id,
    Math.min(endsAt || Infinity, endOfLocalDay(startsAt, tz)),
    { callbackQueryId, replyMarkup: receiptMarkup(env, chatId, bookingId, hasScreenshot) }
  );
}

// A new court is not posted to the group. From 22 to 26 Nov 2026 a "Court X
// booked" notice tagged the roster, but it had no button, so nobody could
// clear it, and it sat in the group until the court ended. The group now
// holds only the pinned messages, the next open court and the reminders; the
// board shows the new court, and the reminders tag its players.

function receiptHtml(booking, roster, capacity, tz) {
  const startsAt = booking.startsAt ?? booking.starts_at;
  const endsAt = booking.endsAt ?? booking.ends_at;
  return `🎾 <b>${escapeHtml(courtName(booking))} booked</b>\n` +
    `${formatDate(startsAt, tz)} · ${compactTimeRange(startsAt, endsAt, tz)}\n` +
    `👥 ${playerTags(roster)} · ${slotsLabel(roster, capacity)}`;
}

// Older rows hold Telegram file IDs. Only this marker refers to a stored crop.
const CROP_REFERENCE = 'crop:v1';

export function screenshotButton(env, chatId, bookingId, text = '📎 View screenshot') {
  const url = miniAppLink(env, chatId, bookingId ? `screenshots_${bookingId}` : 'screenshots');
  return url ? { text, url } : {
    text, callback_data: bookingId ? `sb:screenshot:${bookingId}` : 'sb:screenshots',
  };
}

function hasScreenshotInChat(booking, chatId) {
  return booking.screenshot_file_id === CROP_REFERENCE && booking.screenshot_chat_id === chatId;
}

// The :r suffix returns Keep booking to the booker's own receipt.
function receiptMarkup(env, chatId, bookingId, hasScreenshot) {
  const rows = [[OK_MARKUP.inline_keyboard[0][0],
    { text: '🗑 Cancel booking', callback_data: `sb:delete:${bookingId}:r` }]];
  if (hasScreenshot) rows.push([screenshotButton(env, chatId, bookingId)]);
  return { inline_keyboard: rows };
}

// The receipt drawn again, for Keep booking on a cancel opened from it.
export async function receiptView(env, chatId, bookingId) {
  const { booking, roster, tz } = await courtWithRoster(env, chatId, bookingId);
  if (!booking) return null;
  return {
    html: receiptHtml(booking, roster, booking.capacity || DEFAULT_CAPACITY, tz),
    replyMarkup: receiptMarkup(env, chatId, booking.id, hasScreenshotInChat(booking, chatId)),
  };
}

export async function addBooking(
  env, chatId, parsed, from, sourceText = null,
  {
    allowConflict = false, callbackQueryId = null, bookedFor = null, free = false, companions = {},
    receipt = true, defer = null, screenshot = null, screenshotNote = '',
  } = {}
) {
  const now = Date.now();
  const preReminderAt = parsed.startsAt - 2 * 60 * 60 * 1000;
  // A court booked inside its own reminder windows is not news to anyone, so
  // both flags start spent rather than firing on the next cron tick.
  const preReminderSent = parsed.skipPreReminder || preReminderAt <= now ? 1 : 0;
  const reminderSent = parsed.reminderAt <= now ? 1 : 0;
  const capacity = defaultCapacity(env);
  // Bind the children to this unique attempt. A conflict produces no booking
  // and therefore no dependent inserts, even with an identical existing court.
  const creationToken = crypto.randomUUID();
  const create = env.DB.prepare(
    `INSERT INTO bookings
      (chat_id, court, starts_at, ends_at, reminder_at, reminder_sent, pre_reminder_at,
       pre_reminder_sent, capacity, created_by_user_id, created_by_name, source_text, created_at,
       free, screenshot_file_id, screenshot_kind, screenshot_chat_id, creation_token)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE ? = 1 OR NOT EXISTS (
       SELECT 1 FROM bookings
       WHERE chat_id = ? AND LOWER(TRIM(court)) = LOWER(TRIM(?))
         AND starts_at < ? AND ends_at > ?
     )`
  ).bind(
    dataChatId(env, chatId), parsed.court, parsed.startsAt, parsed.endsAt, parsed.reminderAt,
    reminderSent, preReminderAt, preReminderSent, capacity,
    // An admin can record somebody else as the booker: that person owns the
    // booking — seated first, billed the booker's share, allowed to cancel it
    // — while the audit row still names the admin who typed it in. A typed
    // name the bot does not know carries no id, so only admins can cancel.
    bookedFor ? bookedFor.userId || null : from && from.id || null,
    bookedFor ? bookedFor.name : actorName(from), sourceText, now, free ? 1 : 0,
    screenshot ? CROP_REFERENCE : null, screenshot ? 'photo' : null, screenshot ? chatId : null,
    creationToken, allowConflict ? 1 : 0,
    dataChatId(env, chatId), parsed.court, parsed.endsAt, parsed.startsAt
  );
  const statements = [create, env.DB.prepare(
    `INSERT INTO booking_audit (booking_id,chat_id,action,actor_user_id,actor_name,source_text,
       before_json,after_json,created_at)
     SELECT id,chat_id,'added',?,?,?,NULL,?,? FROM bookings WHERE creation_token = ?`
  ).bind(from?.id || null, actorName(from), sourceText || null,
    JSON.stringify(bookingSnapshot(parsed)), now, creationToken)];
  for (const player of initialSeats(env, from, capacity, bookedFor, companions)) {
    statements.push(env.DB.prepare(
      `INSERT INTO booking_players (booking_id,chat_id,user_id,slug,name,added_by_user_id,heads,created_at)
       SELECT id,?,?,?,?,?,?,? FROM bookings WHERE creation_token = ?`
    ).bind(chatId, player.userId || null, player.slug, player.name, from?.id || null,
      player.heads || 1, now, creationToken));
  }
  if (screenshot) statements.push(env.DB.prepare(
    'INSERT INTO booking_screenshot_crops (booking_id, jpeg) SELECT id, ? FROM bookings WHERE creation_token = ?'
  ).bind(new Uint8Array(screenshot), creationToken));
  // D1 batches are transactional. No concurrent Join can observe an empty
  // intermediate court, and a failed crop or audit rolls back the entire write.
  const [result] = typeof env.DB.batch === 'function'
    ? await env.DB.batch(statements)
    : await Promise.all(statements.map(statement => statement.run()));
  if (!result.meta.changes) {
    throw new BookingConflictError(await findBookingConflicts(env, chatId, parsed));
  }
  const bookingId = result.meta.last_row_id;
  // The board and the receipt are independent, so they go out together, and
  // each failure stays its own: the booking is committed, so reporting the
  // whole operation as failed would invite a duplicate retry, and
  // updateBoard has queued a maintenance retry of its own.
  // Booked on behalf, the receipt is skipped: it would be an unprompted
  // ephemeral to somebody who tapped nothing — the kind Telegram drops.
  // The attribution is for the record, and the board carries the news. The
  // Mini App asks for none: it shows its own confirmation, and has no tap for
  // Telegram to deliver an ephemeral receipt against.
  await afterCommit(() => Promise.all([
    updateBoard(env, chatId).catch((error) => {
      console.log(`Board refresh after adding booking ${bookingId} failed: ${error.stack || error}`);
    }),
    !bookedFor && receipt
      ? confirmToBooker(env, chatId, bookingId, parsed, capacity, from, {
          callbackQueryId, hasScreenshot: Boolean(screenshot), screenshotNote,
        })
        .catch((error) => {
          console.log(`Receipt for booking ${bookingId} failed: ${error.stack || error}`);
        })
      : null,
  ]), defer);
  return bookingId;
}

// What follows a committed change: the board, notices and receipts. With
// `defer` the work starts at once and the caller answers without waiting for
// it; without, it is awaited here. It never rejects: each piece logs its own
// failure.
async function afterCommit(work, defer) {
  const task = () => Promise.resolve().then(work).catch((error) => {
    console.log(`Post-commit work failed: ${error.stack || error}`);
  });
  if (defer) {
    defer(task);
    return;
  }
  await task();
}

export async function updateBooking(
  env, chatId, id, parsed, from, sourceText = null,
  { allowConflict = false, expected = null, defer = null } = {}
) {
  const before = await env.DB.prepare('SELECT * FROM bookings WHERE id = ? AND chat_id = ?')
    .bind(id, dataChatId(env, chatId)).first();
  if (!before) return false;
  // A form saves the whole booking, not just the field it was opened for, so
  // one left open while somebody else moved the court would quietly move it
  // back. It carries what the court held when it opened; anything different
  // now means it is out of date.
  if (expected && (Number(expected.startsAt) !== before.starts_at
    || Number(expected.endsAt) !== before.ends_at
    || String(expected.court) !== String(before.court))) return 'changed';
  // Saved as it already was: nothing to write, and nothing to tell the court.
  if (String(parsed.court) === String(before.court) && parsed.startsAt === before.starts_at
    && parsed.endsAt === before.ends_at) return true;
  const now = Date.now();
  // A stale form must not move a court after it has finished. In particular,
  // an admin can open an edit during play and leave it on screen past the end;
  // without this unconditional guard the already-played court escapes charging.
  if (before.ends_at <= now) return 'played';
  // The form can be saved long after it was opened, so the start is checked
  // here as well as when the form is opened: without it a court that came into
  // play while somebody sat on the wizard could still be moved off the tab.
  if (from && before.starts_at <= now && !(await isChatAdmin(env, chatId, from))) {
    return 'started';
  }
  const preReminderAt = parsed.startsAt - 2 * 60 * 60 * 1000;
  const updateStatement = env.DB.prepare(
    `UPDATE bookings SET
       court = ?, starts_at = ?, ends_at = ?, reminder_at = ?,
       screenshot_file_id = NULL, screenshot_kind = NULL, screenshot_chat_id = NULL,
       reminder_sent = ?, pre_reminder_at = ?, pre_reminder_sent = ?
     WHERE id = ? AND chat_id = ? AND ends_at > ?
       AND court = ? AND starts_at = ? AND ends_at = ? AND (
       ? = 1 OR NOT EXISTS (
         SELECT 1 FROM bookings AS other
         WHERE other.chat_id = ?
           AND LOWER(TRIM(other.court)) = LOWER(TRIM(?))
           AND other.starts_at < ? AND other.ends_at > ? AND other.id != ?
       )
     )`
  ).bind(
    parsed.court, parsed.startsAt, parsed.endsAt, parsed.reminderAt,
    parsed.reminderAt <= now ? 1 : 0, preReminderAt,
    parsed.skipPreReminder || preReminderAt <= now ? 1 : 0, id, dataChatId(env, chatId), now,
    // Only onto the row as it was read: two saves racing between that read
    // and this write would otherwise both pass the `expected` check above,
    // and the second would quietly undo the first.
    before.court, before.starts_at, before.ends_at,
    allowConflict ? 1 : 0,
    dataChatId(env, chatId), parsed.court, parsed.endsAt, parsed.startsAt, id
  );
  const resetReminders = env.DB.prepare(
    `UPDATE booking_players SET reminder_sent = ?, pre_reminder_sent = ?
     WHERE booking_id = ? AND EXISTS (
       SELECT 1 FROM bookings
       WHERE id = ? AND chat_id = ? AND court = ?
         AND starts_at = ? AND ends_at = ? AND reminder_at = ?
     )`
  ).bind(
    parsed.reminderAt <= now ? 1 : 0, parsed.skipPreReminder || preReminderAt <= now ? 1 : 0,
    id, id, dataChatId(env, chatId), String(parsed.court),
    parsed.startsAt, parsed.endsAt, parsed.reminderAt
  );
  // Detach old-time reminders in the move transaction, before another Worker
  // can publish the new generation. The key guard also protects the fallback
  // path from detaching a newly published reminder.
  const unlinkReminders = env.DB.prepare(
    `UPDATE sent_messages SET booking_id = NULL WHERE booking_id = ?
     AND reminder_head IS NOT NULL AND reminder_key IS NOT (SELECT ${reminderSqlKey('b')} FROM bookings b WHERE b.id = ?)`
  ).bind(id, id);
  let result;
  if (typeof env.DB.batch === 'function') {
    const outcomes = await env.DB.batch([
      updateStatement,
      resetReminders,
      unlinkReminders,
      auditStatement(env, id, chatId, 'edited', from, sourceText, before, parsed,
        { requireState: parsed }),
    ]);
    result = outcomes[0];
  } else {
    result = await updateStatement.run();
  }
  if (!result.meta.changes) {
    const current = await env.DB.prepare(
      'SELECT * FROM bookings WHERE id = ? AND chat_id = ?'
    ).bind(id, dataChatId(env, chatId)).first();
    if (current && current.ends_at <= Date.now()) return 'played';
    if (current && (String(current.court) !== String(before.court)
      || current.starts_at !== before.starts_at || current.ends_at !== before.ends_at)) return 'changed';
    const conflicts = await findBookingConflicts(env, chatId, parsed, id);
    if (conflicts.length) throw new BookingConflictError(conflicts);
    return false;
  }
  // The roster claims its own reminders, so a booking moved to another day has
  // to hand them back or everyone already told hears nothing about the new one.
  if (typeof env.DB.batch !== 'function') {
    await resetReminders.run();
    await unlinkReminders.run();
    await recordAudit(env, id, chatId, 'edited', from, sourceText, before, parsed);
  }
  // A moved court is news to everyone on it: the re-armed reminders would say
  // so eventually, but not before somebody plans their evening around the old
  // time. Old details ride along so the change reads as a change.
  await afterCommit(async () => {
    const roster = await rosterFor(env, id);
    if (roster.length) {
      const tz = await getTimezone(env, chatId);
      await notifyRosterDirectly(env, chatId, roster,
        `✏️ <b>Booking changed</b> by <b>${escapeHtml(actorName(from) || 'an admin')}</b>\n` +
        `Now: ${escapeHtml(courtName(parsed))} · ${formatDate(parsed.startsAt, tz)} · ` +
        `${compactTimeRange(parsed.startsAt, parsed.endsAt, tz)}\n` +
        `Was: ${escapeHtml(courtName(before))} · ${formatDate(before.starts_at, tz)} · ` +
        `${compactTimeRange(before.starts_at, before.ends_at, tz)}`,
        endOfLocalDay(parsed.startsAt, tz), from && from.id).catch((error) => {
        console.log(`Change notice for booking ${id} failed: ${error.stack || error}`);
      });
    }
    await updateBoard(env, chatId);
  }, defer);
  return true;
}

const BOOKING_GONE = 'That booking has already gone.';

// The hour of play is when everybody on the court is committed to their share:
// the charge is only written when the booking expires, so a booker who cancels
// — or moves the court to tomorrow and cancels it there — during that hour
// erases the whole roster's bill. An admin can still act, because a no-show or
// a court nobody could get into is theirs to sort out.
export const BOOKING_STARTED =
  'That court has already started, so only a group admin can change it.';

export const BOOKING_CHANGED =
  'Somebody changed this booking while you had it open. Open it again to see the latest.';

// Booking ids are small sequential numbers, so without this any member could
// walk the whole group's history away. One rule for /cancel and for every button
// that edits or deletes: whoever booked the court, or a group admin, and only
// until the court starts. A refusal says nothing about the booking beyond who to
// ask. `from` is null only on the automatic expiry sweep, which answers to the
// clock rather than to a person.
export async function authorizeBookingChange(env, chatId, id, from, action = 'change') {
  const booking = await env.DB.prepare('SELECT * FROM bookings WHERE id = ? AND chat_id = ?')
    .bind(id, dataChatId(env, chatId)).first();
  if (!booking) return { allowed: false, status: 'gone', message: BOOKING_GONE, booking: null };
  if (!from) return { allowed: true, status: 'ok', message: '', booking };
  const booked = booking.created_by_user_id
    && Number(booking.created_by_user_id) === Number(from.id);
  // Asked at most once and only when it is needed: the booker's own path costs
  // no getChatMember round trip until their court has started.
  let admin;
  const isAdmin = () => (admin ??= isChatAdmin(env, chatId, from));
  if (!booked && !(await isAdmin())) {
    return {
      allowed: false,
      status: 'forbidden',
      message: `Only ${booking.created_by_name || 'whoever booked it'} or a group admin ` +
        `can ${action} that booking.`,
      booking: null,
    };
  }
  if (booking.starts_at <= Date.now() && !(await isAdmin())) {
    return { allowed: false, status: 'started', message: BOOKING_STARTED, booking: null };
  }
  return { allowed: true, status: 'ok', message: '', booking };
}

export async function cancelBooking(
  env, chatId, id, from = null, sourceText = null, { defer = null } = {}
) {
  const permitted = await authorizeBookingChange(env, chatId, id, from, 'cancel');
  if (!permitted.allowed) return permitted;
  const booking = permitted.booking;
  // A court that has been played has to reach the tab, so only removeExpiredBookings
  // may take it away. Cancelling one by hand would erase the bill with it.
  if (from && booking.ends_at <= Date.now()) {
    return {
      allowed: false,
      status: 'played',
      message: 'That court has already been played, so it stays on the tab.',
      booking: null,
    };
  }
  // Read before the delete: clearRoster is about to take the only record of
  // who needs to hear that this court is gone.
  const roster = await rosterFor(env, id);
  const deleteBooking = env.DB.prepare('DELETE FROM bookings WHERE id = ? AND chat_id = ?')
    .bind(id, dataChatId(env, chatId));
  let result;
  if (typeof env.DB.batch === 'function') {
    const outcomes = await env.DB.batch([
      auditStatement(env, id, chatId, 'deleted', from, sourceText, booking, null,
        { requireBooking: true }),
      env.DB.prepare('DELETE FROM booking_players WHERE booking_id = ?').bind(id),
      deleteBooking,
    ]);
    result = outcomes[2];
  } else {
    result = await deleteBooking.run();
  }
  if (!result.meta.changes) {
    return { allowed: false, status: 'gone', message: BOOKING_GONE, booking: null };
  }
  // A cancelled booking is never played, so it never reaches the tab.
  if (typeof env.DB.batch !== 'function') {
    await clearRoster(env, id);
    await recordAudit(env, id, chatId, 'deleted', from, sourceText, booking, null);
  }
  // The roster hears before the board is touched, for the same reason a join
  // notice does: a board Telegram refuses to edit must not swallow the one
  // message that stops somebody showing up to a cancelled court. Their morning
  // reminder may already be in hand; silence here is how no-shows happen.
  await afterCommit(async () => {
    if (roster.length) {
      const tz = await getTimezone(env, chatId);
      await notifyRosterDirectly(env, chatId, roster,
        `🗑 <b>Cancelled</b> — ${escapeHtml(courtName(booking))}\n` +
        `${formatDate(booking.starts_at, tz)} · ` +
        `${compactTimeRange(booking.starts_at, booking.ends_at, tz)}` +
        (from ? `\nCancelled by <b>${escapeHtml(actorName(from))}</b>.` : ''),
        endOfLocalDay(booking.starts_at, tz), from && from.id).catch((error) => {
        console.log(`Cancel notice for booking ${id} failed: ${error.stack || error}`);
      });
    }
    await updateBoard(env, chatId);
  }, defer);
  return { allowed: true, status: 'cancelled', message: '', booking };
}

// "9pm", or "9:30pm" when there are minutes to show.
async function activeBookings(env, chatId, now = Date.now()) {
  return (await env.DB.prepare(
    'SELECT * FROM bookings WHERE chat_id = ? AND ends_at > ? ORDER BY starts_at, court, id'
  ).bind(dataChatId(env, chatId), now).all()).results;
}

// The private list is the fallback for everything the board's own buttons
// cannot reach, so it has to be the longer of the two. If it were the same
// length it would drop exactly the courts the board sends people here for.
const MAX_JOIN_BUTTONS = 12;

// The comma Intl puts after the weekday is dropped: these read alongside “·”
// separators, and on a phone every character counts against wrapping.

// Who booked a court, for the Mini App's court list. The organiser books most
// of them, so naming them on every row would be noise that buries the one row
// that is news: a court somebody else took the trouble to book. Their name is
// left off; anyone else's is given. The id is the match where it is known,
// since a handle can change hands; the handle is the fallback for a row
// written before ids were kept, or a booker recorded by name alone.
// This used to be a second line under the court on the pinned schedule. It
// lives in the app now, so the pin stays one line a court.
function otherBooker(owner, booking) {
  if (!booking.created_by_name) return null;
  if (owner) {
    if (owner.userId && booking.created_by_user_id
      && Number(owner.userId) === Number(booking.created_by_user_id)) return null;
    const name = String(booking.created_by_name).toLowerCase();
    if (name === owner.slug || name === owner.name.toLowerCase()) return null;
  }
  return booking.created_by_name;
}

// The board stays about who is playing. Money lives on the tab.
// Room first, then the head count: "1 slot · 2/3" answers "can I join" at a
// glance and "how big is the game" right behind it. A full court needs no
// ratio — full already says 3 of 3.
function slotsLabel(roster, capacity) {
  const heads = rosterHeads(roster);
  const free = Math.max(0, capacity - heads);
  if (!free) return 'full';
  return `${free} slot${free === 1 ? '' : 's'} · ${heads}/${capacity}`;
}

// Both the Mini App and the callback verify access in the upload group.
function boardButtons(env, chatId, bookings) {
  if (!bookings.length) return { inline_keyboard: [] };
  const app = miniAppLink(env, chatId);
  const rows = [[app ? { text: '🎾 Courts', url: app } : { text: '🙋 Join', callback_data: 'sb:join' }]];
  const attached = bookings.filter(booking => hasScreenshotInChat(booking, chatId));
  if (attached.length === 1) {
    rows[0].push(screenshotButton(env, chatId, attached[0].id, '📎 Screenshot'));
  } else if (attached.length > 1) {
    rows[0].push(screenshotButton(env, chatId, null, '📎 Screenshots'));
  }
  return { inline_keyboard: rows };
}

// A court's name on a button: as short as it can stay unambiguous, since a
// phone truncates button text from the right.
function shortBookingLabel(booking, tz) {
  return `${shortDate(booking.starts_at, tz)} ` +
    `${compactTimeRange(booking.starts_at, booking.ends_at, tz)} · ` +
    `${shortCourtName(booking)}`;
}

// The court list is built per person and sent only to them, so it can offer
// Join for courts they are not on and Leave for the ones they are. A shared
// keyboard on the pinned board could never tell the two apart.
export async function joinPickerView(env, chatId, from, isAdmin = false, now = Date.now()) {
  const [active, tz, rosters] = await Promise.all([
    activeBookings(env, chatId, now), getTimezone(env, chatId), chatRosters(env, chatId),
  ]);
  const bookings = active.filter((booking) => booking.starts_at > now);
  if (!bookings.length) return null;
  // May be a promise started alongside the reads above, so the getChatMember
  // round trip it hides costs no extra wall clock. isChatAdmin never rejects,
  // which is what makes the early return above safe to leave it unawaited.
  isAdmin = await isAdmin;
  const rows = [];
  // Every court the board lists appears here too, full ones marked rather than
  // hidden: a court you can see pinned and then cannot find in this list reads
  // as a bug, and the board no longer keeps full courts back.
  // The labels are as short as they can stay unambiguous: a phone truncates
  // button text from the right, so the free-slot count — the reason to tap —
  // has to survive the cut. Full rows drop it; the padlock already says full.
  for (const booking of bookings.slice(0, MAX_JOIN_BUTTONS)) {
    const roster = rosters.get(booking.id) || [];
    const capacity = booking.capacity || DEFAULT_CAPACITY;
    const label = shortBookingLabel(booking, tz);
    const free = Math.max(0, capacity - rosterHeads(roster));
    if (roster.some((player) => matchesPlayer(player, from))) {
      rows.push([{ text: `🚪 Leave ${label}`, callback_data: `sb:leave:${booking.id}` }]);
    } else if (free) {
      rows.push([{
        text: `🙋 Join ${label} · ${free} left`, callback_data: `sb:join:${booking.id}`,
      }]);
    } else {
      rows.push([{ text: `🔒 Full ${label}`, callback_data: `sb:full:${booking.id}` }]);
    }
  }
  // The board carries a single Join button, so this panel is the only way in.
  // Being private, it can hold what only an admin should act on — and name the
  // rosters, which the shared board deliberately does not.
  if (isAdmin) {
    // Seating somebody is the admin action taken most, and it is nearly always
    // on the next court with room — the one the availability message points
    // at. Reaching it through Manage was five taps: Join, Manage, the court,
    // "add a player", the name. This row opens the seat picker for that court
    // directly, making it three. Every other court still goes through Manage.
    const open = bookings.find((booking) => {
      const roster = rosters.get(booking.id) || [];
      return rosterHeads(roster) < (booking.capacity || DEFAULT_CAPACITY);
    });
    if (open) {
      rows.push([{
        text: `➕ Seat someone · ${shortBookingLabel(open, tz)}`,
        callback_data: `sb:addp:${open.id}`,
      }]);
    }
    rows.push([{ text: '⚙️ Manage bookings', callback_data: 'sb:manage' }]);
  }
  if (bookings.some((booking) => canListScreenshot(booking, chatId, from, isAdmin))) {
    rows.push([screenshotButton(env, chatId, null, '📎 Booking screenshots')]);
  }
  rows.push([{ text: '➕ Add booking', callback_data: 'sb:add' }]);
  rows.push([{ text: '✕ Close', callback_data: 'sb:close' }]);

  const lines = ['🎾 <b>Courts you can join</b>', '', 'Only you can see this list.'];
  const dropped = bookings.length - Math.min(bookings.length, MAX_JOIN_BUTTONS);
  // Never claim to be the complete list when it is not.
  if (dropped) lines.push(`${dropped} further court${dropped === 1 ? '' : 's'} not shown.`);
  // You can see who you are playing with, on the courts you are on. An admin
  // sees every court, because keeping the household straight is their job. The
  // board names nobody, so this is the only place either of them can read it.
  for (const booking of bookings.slice(0, MAX_JOIN_BUTTONS)) {
    const roster = rosters.get(booking.id) || [];
    if (!isAdmin && !roster.some((player) => matchesPlayer(player, from))) continue;
    lines.push('');
    lines.push(`${shortDate(booking.starts_at, tz)} · ` +
      `${shortClock(booking.starts_at, tz)} · <b>${escapeHtml(courtName(booking))}</b>`);
    lines.push(`👥 ${playerTags(roster)}`);
  }
  return {
    html: lines.join('\n'),
    replyMarkup: { inline_keyboard: rows },
  };
}

// `pinned` also reads each showing chat's pinned ids alongside, so the redraw
// that follows edits straight away instead of reading them first.
async function renderBoard(env, chatId, now, { pinned = false } = {}) {
  const [tz, bookings, rosters, settings] = await Promise.all([
    getTimezone(env, chatId), activeBookings(env, chatId, now), chatRosters(env, chatId),
    // A failed read is left undefined, so that chat reads its own inside its
    // own try: one sibling's blip must not fail every board.
    pinned ? Promise.all(boardChats(env, chatId).map((chat) => pinnedIds(env, chat).catch(() => undefined))) : null,
  ]);
  // Shared courts have different attachments in each group.
  return { bookings, settings, htmlFor: chat => scheduleHtml(env, chat, bookings, rosters, tz, now) };
}

function scheduleHtml(env, chatId, bookings, rosters, tz, now) {
  if (!bookings.length) return null;

  // A schedule: one line per court, and nothing to act on. It sat beside the
  // "next available court" message looking like a copy of it — same emoji,
  // same countdown, same court line, same roster — so it says only what is
  // booked and leaves "join this one" to that message, which names who is on
  // it. Every court is listed, full ones included: the board is the answer to
  // "what is booked", and a court missing from it reads as a court nobody
  // took. The open slots are what is bold, so the courts with room pop at a
  // glance; a full one stays plain, since struck through it read as cancelled.
  // Who booked a court is in the Mini App's list, not here.
  // The heading is short because Telegram's pinned bar shows the message as
  // one cut-off line: every character of title is one less of the next court.
  const lines = ['📌 <b>Courts</b>', ''];
  for (const booking of bookings) {
    const roster = rosters.get(booking.id) || [];
    const free = Math.max(0, (booking.capacity || DEFAULT_CAPACITY) - rosterHeads(roster));
    // Its roster is locked once it starts, so a court in play has no slots
    // left to offer, whatever the count says.
    const state = booking.starts_at <= now ? 'playing now'
      : free ? `<b>${free} slot${free === 1 ? '' : 's'}</b>` : 'full';
    const clip = hasScreenshotInChat(booking, chatId) ? ' 📎' : '';
    lines.push(`${scheduleDay(booking.starts_at, tz, now)} · `
      + `${compactTimeRange(booking.starts_at, booking.ends_at, tz)} · `
      + `${escapeHtml(shortCourtName(booking))} · ${state}${clip}`);
  }
  return lines.join('\n');
}

// "Today" and "Tomorrow" where they apply, the date otherwise. The board is
// redrawn every morning, so a relative day never goes stale.
function scheduleDay(epochMs, tz, now) {
  if (isSameLocalDay(epochMs, now, tz)) return 'Today';
  // Noon on the next local date: 24 hours from late evening can skip a day
  // that the clocks shorten.
  const today = localParts(now, tz);
  if (isSameLocalDay(epochMs, zonedEpoch(today.y, today.mo, today.d + 1, 12, 0, tz), tz)) return 'Tomorrow';
  return shortDate(epochMs, tz);
}

export async function boardHtml(env, chatId, now = Date.now()) {
  return (await renderBoard(env, chatId, now)).htmlFor(chatId);
}

// Every group sharing these bookings gets the same pinned board. A sibling
// chat gone bad — bot kicked, group deleted, pin rights revoked — is logged
// and skipped: it must not take down the chat the tap actually came from,
// which once turned one kicked group into every command failing everywhere.
// Only the acting chat's own failure still surfaces, because there it is the
// answer the person is waiting on.
// Board redraws for one group run one at a time within the isolate, and a
// request while one is already waiting shares it (see serializedRedraw). Tap
// replies no longer wait for the board, so a second tap's redraw could start
// while the first was mid-edit and an older rendering could land last, or,
// with no board pinned yet, both could post and pin one. Each queued redraw
// reads the database when its turn comes, so the last one always shows the
// latest state. Keyed by the shared data chat, since every redraw edits all
// of its groups' boards.
export function updateBoard(env, chatId, now) {
  return serializedRedraw(env.DB, `board:${dataChatId(env, chatId)}`, chatId,
    () => drawBoard(env, chatId, now ?? Date.now()));
}

async function drawBoard(env, chatId, now) {
  const board = await renderBoard(env, chatId, now, { pinned: true });
  // Shared chats are independent Telegram calls. Running them together keeps a
  // dead sibling from adding one full network round trip per group, while the
  // acting chat still decides whether the operation itself succeeds.
  const outcomes = await Promise.all(boardChats(env, chatId).map(async (chat, index) => {
    // The board goes first so that a board posted afresh — the first booking
    // after an empty spell — lands above the announcement rather than below
    // it. Announcement errors are retried by maintenance and do not block the
    // board, and a failed board still lets the announcement move on.
    const html = board.htmlFor(chat);
    const setting = board.settings ? board.settings[index] : undefined;
    let outcome;
    let replyMarkup = null;
    try {
      replyMarkup = html ? boardButtons(env, chat, board.bookings) : null;
      const id = await updatePinnedMessage(
        env, chat, 'board_message_id', html, replyMarkup, 'court board',
        setting === undefined ? {} : { existing: setting }
      );
      outcome = { chat, id };
    } catch (error) {
      outcome = { chat, error };
    }
    // serializedRedraw keeps this isolate's redraws in order, but the cron and
    // a webhook run in separate Workers. One that read before the other's
    // change can land its drawing last: a court missing, a roster out of date,
    // or the board taken down while a court is booked. So the drawing is read
    // back against the database once it is up, beside the announcement's own
    // reads, and one already out of date is left to maintenance to redraw
    // within the minute. A failed redraw is queued below already.
    const outdated = outcome.error ? null : boardOutdated(env, chatId, chat, now, html);
    // The pinned ids as they stand now, so the announcement need not read
    // them again: the board's is whatever was just drawn, or still the old
    // one when the redraw failed.
    const known = setting === undefined ? undefined : {
      board_message_id: outcome.error ? setting?.board_message_id ?? null : outcome.id,
      tab_message_id: setting?.tab_message_id ?? null,
    };
    const drawn = html && !outcome.error
      ? { column: 'board_message_id', html, replyMarkup } : undefined;
    try { await syncAnnouncements(env, chat, now, { pinned: known, drawn }); }
    catch (error) { console.log(`Announcement refresh failed: ${error.message || error}`); }
    if (outdated && await outdated) {
      try { await queuePinnedRefresh(env, chat, 'board'); }
      catch (error) { console.log(`Could not queue board redraw for chat ${chat}: ${error.stack || error}`); }
    }
    return outcome;
  }));
  for (const outcome of outcomes.filter((item) => item.error)) {
    try {
      await queuePinnedRefresh(env, outcome.chat, 'board');
    } catch (queueError) {
      console.log(`Could not queue board refresh for chat ${outcome.chat}: ${queueError.stack || queueError}`);
    }
  }
  for (const outcome of outcomes) {
    if (!outcome.error || outcome.chat === chatId) continue;
    console.log(
      `Board update for sibling chat ${outcome.chat} failed: `
      + `${outcome.error.stack || outcome.error}`
    );
  }
  const acting = outcomes.find((outcome) => outcome.chat === chatId);
  if (acting && acting.error) throw acting.error;
  // The acting chat's pinned id comes back, so a command can say whether a
  // board exists at all — null means nothing is booked and nothing is pinned.
  return acting ? acting.id : null;
}

// Whether the board drawn in `chat` already differs from what the database
// holds. Never throws: the drawing is up, and this only decides a retry.
async function boardOutdated(env, chatId, chat, now, html) {
  try {
    return (await renderBoard(env, chatId, now)).htmlFor(chat) !== html;
  } catch (error) {
    console.log(`Board check after redraw failed: ${error.stack || error}`);
    return false;
  }
}

function bookingLabel(booking, tz) {
  return `${courtName(booking)} · ${shortDate(booking.starts_at, tz)} · ${formatTime(booking.starts_at, tz)}`;
}

// Every panel below the manager sits beside a Close, not only a Back: once a
// player is seated or a court edited the admin is usually done, and walking
// Back through the panel, then the list, to reach Close was three taps to leave.
const CLOSE_BUTTON = { text: '✕ Close', callback_data: 'sb:close' };

// Manage used to redraw the pinned message's keyboard, one shared surface that
// any tap republished to the group. It is a private panel now. It lists every
// active court, matching the board — hiding full ones here would protect
// nothing the board does not already show, and would leave a booked-out court
// with no way to edit or delete it.
const MANAGER_HEADER = '⚙️ <b>Manage bookings</b>\n\nOnly you can see this list.';

export async function managerView(env, chatId, now = Date.now()) {
  const [bookings, tz] = await Promise.all([
    activeBookings(env, chatId, now), getTimezone(env, chatId),
  ]);
  const rows = bookings.map((booking) => [{
    text: `${hasScreenshotInChat(booking, chatId) ? '📎' : '✏️'} ${bookingLabel(booking, tz)}`,
    callback_data: `sb:pick:${booking.id}`,
  }]);
  rows.push([{ text: '➕ Add booking', callback_data: 'sb:add' }]);
  rows.push([{ text: '✕ Close', callback_data: 'sb:close' }]);
  return {
    html: bookings.length ? MANAGER_HEADER
      : `${MANAGER_HEADER}\n\nNothing booked yet.`,
    replyMarkup: { inline_keyboard: rows },
  };
}

function canListScreenshot(booking, chatId, from, admin) {
  return hasScreenshotInChat(booking, chatId) && (admin || booking.created_by_user_id === from?.id);
}

export async function screenshotEntries(env, chatId, from, now = Date.now(), verifiedAdmin = null) {
  const [bookings, tz, admin] = await Promise.all([
    activeBookings(env, chatId, now), getTimezone(env, chatId),
    verifiedAdmin ?? chatRole(env, chatId, from, { maxAgeMs: 0 }).then(role => role === 'admin'),
  ]);
  return bookings.filter(booking => canListScreenshot(booking, chatId, from, admin))
    .map(booking => ({ id: booking.id, label: bookingLabel(booking, tz) }));
}

export async function screenshotListView(env, chatId, from, now = Date.now()) {
  const entries = await screenshotEntries(env, chatId, from, now);
  const rows = entries.map(entry => [screenshotButton(env, chatId, entry.id, `📎 ${entry.label}`)]);
  return {
    html: rows.length ? '📎 <b>Booking screenshots</b>' : 'No upcoming booking screenshots are available to you here.',
    replyMarkup: { inline_keyboard: [...rows, [CLOSE_BUTTON]] },
  };
}

export async function bookingScreenshot(env, chatId, bookingId, from, {
  verifiedAdmin = null, includeImage = true,
} = {}) {
  const role = verifiedAdmin == null ? await chatRole(env, chatId, from, { maxAgeMs: 0 })
    : verifiedAdmin ? 'admin' : 'member';
  if (role !== 'admin' && role !== 'member') return null;
  // Check ownership and expiry in the same read as the image. Old Telegram
  // buttons only need to verify the crop exists to issue a Mini App link.
  return env.DB.prepare(
    `SELECT b.id, b.ends_at${includeImage ? ', c.jpeg' : ''}
     FROM booking_screenshot_crops c JOIN bookings b ON b.id = c.booking_id
     WHERE b.id = ? AND b.chat_id = ? AND b.screenshot_chat_id = ? AND b.ends_at > ?
       AND b.screenshot_file_id = ? AND (b.created_by_user_id = ? OR ? = 1)`
  ).bind(bookingId, dataChatId(env, chatId), chatId, Date.now(), CROP_REFERENCE, from.id, role === 'admin' ? 1 : 0).first();
}

// The same courts and controls as the Manage panels, as plain data for the
// Mini App: it draws its own screens, so it needs facts rather than keyboards.
// Labels are formatted here, in the group's timezone, so the page never has to
// know what that timezone is.
const pad = (value) => String(value).padStart(2, '0');
const isoDate = ({ y, mo, d }) => `${y}-${pad(mo)}-${pad(d)}`;
const isoClock = ({ h, mi }) => `${pad(h)}:${pad(mi)}`;

function courtSummary(env, booking, roster, tz, now, viewer = null) {
  const start = localParts(booking.starts_at, tz);
  const end = localParts(booking.ends_at, tz);
  return {
    id: booking.id,
    court: courtName(booking),
    date: shortDate(booking.starts_at, tz),
    time: compactTimeRange(booking.starts_at, booking.ends_at, tz),
    heads: rosterHeads(roster),
    capacity: booking.capacity || DEFAULT_CAPACITY,
    free: Boolean(booking.free),
    started: booking.starts_at <= now,
    mine: Boolean(viewer) && roster.some((player) => matchesPlayer(player, viewer)),
    // Whoever booked a court may change or cancel it, as /cancel and the chat
    // buttons let them; authorizeBookingChange still decides on the server.
    booker: Boolean(viewer && booking.created_by_user_id)
      && Number(booking.created_by_user_id) === Number(viewer.id),
    // Named on the list only when it was not the organiser; a court's own
    // screen names the booker whoever it was (see courtDetail).
    bookedBy: otherBooker(ownerIdentity(env), booking),
    players: roster.map((player) => ({
      id: player.id, name: player.name, heads: playerHeads(player),
      unbilled: isHouseholdPlayer(env, player),
    })),
    // The edit form's starting values, and what a save checks the court
    // still holds, so a form left open cannot undo somebody else's change.
    edit: {
      date: isoDate(start), start: isoClock(start), end: isoClock(end), court: String(booking.court),
    },
    stamp: { startsAt: booking.starts_at, endsAt: booking.ends_at, court: String(booking.court) },
  };
}

// Members get what the 🙋 Join list gives them: courts still to come, and the
// names only on the courts they are on. An admin sees every court, in play
// too, with every roster, and who can be named as a booker.
export async function courtList(env, chatId, { viewer = null, admin = false } = {}, now = Date.now()) {
  const role = Promise.resolve(admin);
  const [active, tz, known, rosters, isAdmin] = await Promise.all([
    activeBookings(env, chatId, now), getTimezone(env, chatId),
    role.then((allowed) => allowed ? knownPlayers(env, chatId) : []), chatRosters(env, chatId), role,
  ]);
  admin = isAdmin;
  const bookings = admin ? active : active.filter((booking) => booking.starts_at > now);
  const courts = bookings.map((booking) =>
    courtSummary(env, booking, rosters.get(booking.id) || [], tz, now, viewer));
  if (!admin) for (const court of courts) if (!court.mine) court.players = [];
  return {
    admin,
    courts,
    // For the add form: the earliest date it can offer, and who can be
    // recorded as the booker.
    today: isoDate(localParts(now, tz)),
    players: known
      .map((player) => ({ slug: player.slug, name: player.name }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

// A court, its roster and the timezone, read together: every panel starts
// with these, and none depends on another. A roster read for a booking that
// turns out to be gone is simply dropped.
async function courtWithRoster(env, chatId, bookingId) {
  const [booking, roster, tz] = await Promise.all([
    openBooking(env, chatId, bookingId), rosterFor(env, bookingId), getTimezone(env, chatId),
  ]);
  return { booking, roster, tz };
}

export async function courtDetail(env, chatId, bookingId, viewer = null, now = Date.now()) {
  // The seat picker's lookups need only the chat, so they start alongside.
  const lookups = seatLookups(env, chatId);
  const { booking, roster, tz } = await courtWithRoster(env, chatId, bookingId);
  if (!booking) {
    lookups.catch(() => {});
    return null;
  }
  const { free, guest, candidates } = await seatOptions(env, chatId, booking, roster, 1, lookups);
  return {
    ...courtSummary(env, booking, roster, tz, now, viewer),
    bookedBy: booking.created_by_name || null,
    canRaise: (booking.capacity || DEFAULT_CAPACITY) < MAX_CAPACITY,
    seat: {
      free,
      host: ownerName(env),
      guest,
      candidates: candidates.map((player) => ({ slug: player.slug, name: player.name })),
    },
  };
}

export async function bookingPanelView(env, chatId, bookingId) {
  const { booking, roster, tz } = await courtWithRoster(env, chatId, bookingId);
  if (!booking) return null;
  const capacity = booking.capacity || DEFAULT_CAPACITY;
  const rows = [
    [{ text: `✏️ ${bookingLabel(booking, tz)}`, callback_data: `sb:pick:${booking.id}` }],
    [
      { text: '📅 Change date', callback_data: `sb:edit:${booking.id}:d` },
      { text: '🔢 Change court', callback_data: `sb:edit:${booking.id}:c` },
    ],
    [{ text: '🕐 Change time', callback_data: `sb:edit:${booking.id}:t` }],
  ];
  if (hasScreenshotInChat(booking, chatId)) rows.push([screenshotButton(env, chatId, booking.id)]);
  if (capacity < MAX_CAPACITY) {
    rows.push([{
      text: `👥 Admin: room for ${capacity + 1}`, callback_data: `sb:cap:${booking.id}`,
    }]);
  }
  // Only while a slot is free: seating somebody never squeezes past capacity.
  if (rosterHeads(roster) < capacity) {
    rows.push([{
      text: '➕ Admin: add a player', callback_data: `sb:addp:${booking.id}`,
    }]);
  }
  if (roster.length) {
    rows.push([{
      text: '👥 Admin: +1 for a player', callback_data: `sb:plus:${booking.id}`,
    }]);
    rows.push([{
      text: '🚪 Admin: remove a player', callback_data: `sb:kick:${booking.id}`,
    }]);
  }
  rows.push([{ text: '🗑 Delete booking', callback_data: `sb:delete:${booking.id}` }]);
  rows.push([{ text: '← Back to bookings', callback_data: 'sb:manage' }, CLOSE_BUTTON]);
  // The board cannot name the roster without repeating the same handles on
  // every row, but this panel is private and about one court, so it is the
  // place to answer who is playing.
  // The booker is named here and nowhere else visible: attribution is for
  // admins keeping the record straight, not for the board or the group.
  return {
    html: `⚙️ <b>${escapeHtml(bookingLabel(booking, tz))}</b>\n`
      + `👥 ${playerTags(roster)} · ${slotsLabel(roster, capacity)}\n`
      + (booking.created_by_name
        ? `📝 Booked by ${escapeHtml(booking.created_by_name)}\n` : '')
      + (booking.free ? '🆓 Free court — nobody is billed\n' : '')
      + '\nOnly you can see this.',
    replyMarkup: { inline_keyboard: rows },
  };
}

// What the seat picker can offer on one court, for the chat panel and the Mini
// App alike. The organiser's free guest is a seat for somebody they are not
// charging: it takes one slot when the organiser is seated and two when an
// admin took them off, and the same control turns it off again.
//
// One person can be known under two keys — their @handle, and the numeric
// account their charges are filed under — and offering both let an admin
// seat them twice, splitting the court over a head that was never there.
// Everyone is compared by account: their id where one is known, directly or
// through the alias a handle was first charged under.
// The two reads behind the seat picker; they need only the chat, so a caller
// can start them before it has the booking in hand.
function seatLookups(env, chatId) {
  return Promise.all([
    knownPlayers(env, chatId),
    env.DB.prepare(
      'SELECT slug, user_id FROM ledger_identity_aliases WHERE chat_id = ? AND user_id > 0'
    ).bind(dataChatId(env, chatId)).all(),
  ]);
}

export async function seatOptions(env, chatId, booking, roster, heads = 1, lookups = null) {
  const capacity = booking.capacity || DEFAULT_CAPACITY;
  const free = capacity - rosterHeads(roster);
  const owner = ownerIdentity(env);
  const host = ownerRow(env, roster);
  const guestOn = Boolean(host) && playerHeads(host) > 1;
  const guest = owner && (guestOn || free >= (host ? 1 : 2)) ? { on: guestOn } : null;
  if (heads > free) {
    if (lookups) lookups.catch(() => {});
    return { free, guest, candidates: [] };
  }
  const [known, aliases] = await (lookups || seatLookups(env, chatId));
  const aliasIds = new Map((aliases.results || []).map((row) => [row.slug, row.user_id]));
  const accountOf = (player) => {
    const slug = String(player.slug).toLowerCase();
    const userId = player.user_id || aliasIds.get(slug);
    return userId ? `u${userId}` : slug;
  };
  const seated = new Set(roster.flatMap((player) => [player.slug, accountOf(player)]));
  const offered = new Set();
  const encoder = new TextEncoder();
  const candidates = known
    .filter((player) => !seated.has(player.slug) && !seated.has(accountOf(player)))
    // Telegram caps callback_data at 64 bytes; a slug that will not fit
    // cannot be offered as a button.
    .filter((player) => encoder
      .encode(`sb:addp:${booking.id}:${heads}:${player.slug}`).length <= 64)
    // The @handle spelling is the one an admin recognises, so it goes first
    // and is the one kept.
    .sort((a, b) => Number(!a.slug.startsWith('@')) - Number(!b.slug.startsWith('@')))
    .filter((player) => !offered.has(accountOf(player)) && offered.add(accountOf(player)))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, MAX_JOIN_BUTTONS);
  return { free, guest, candidates };
}

// Who an admin can seat: everyone the bot knows who is not already on this
// court, while a slot is free. Somebody the bot has never seen is not listed —
// they are in the group anyway, and can tap 🙋 Join themselves.
//
// heads is what the toggle at the top of the keyboard is holding: 2 seats the
// next person tapped with a friend, and needs two free slots rather than one,
// so the whole panel is unavailable when only one is left.
export async function addPlayerView(env, chatId, bookingId, heads = 1) {
  const lookups = seatLookups(env, chatId);
  const { booking, roster, tz } = await courtWithRoster(env, chatId, bookingId);
  if (!booking) {
    lookups.catch(() => {});
    return null;
  }
  const { free, guest, candidates } = await seatOptions(
    env, chatId, booking, roster, heads, lookups
  );
  const guestRow = guest
    ? [{
      text: guest.on
        ? `➖ ${ownerName(env)} +1 — guest off`
        : `🎁 ${ownerName(env)} +1 — free guest`,
      callback_data: `sb:addp:${bookingId}:guest`,
    }]
    : null;
  if (!candidates.length && !guestRow) return null;
  // The toggle sits above the names because it changes what tapping one of them
  // does, and a switch read after the fact is a switch nobody read.
  const rows = [[heads > 1
    ? {
      text: '👥 Bringing a friend: yes — pays double',
      callback_data: `sb:addp:${bookingId}:h1`,
    }
    : {
      text: '👥 Bringing a friend: no',
      callback_data: `sb:addp:${bookingId}:h2`,
    }]];
  for (const player of candidates) {
    rows.push([{
      text: `➕ ${player.name}`,
      callback_data: `sb:addp:${bookingId}:${heads}:${player.slug}`,
    }]);
  }
  if (guestRow) rows.push(guestRow);
  rows.push([{ text: '← Back', callback_data: `sb:pick:${bookingId}` }, CLOSE_BUTTON]);
  return {
    html: `➕ <b>Seat somebody on ${escapeHtml(bookingLabel(booking, tz))}</b>\n\n`
      + (heads > 1
        ? 'They take two slots and pay two shares. The friend is nobody the bot '
          + 'knows — whoever you seat sponsors them.'
        : 'They are billed like anyone who joined themselves. Anyone not listed '
          + 'can tap 🙋 Join on the pinned board.'),
    replyMarkup: { inline_keyboard: rows },
  };
}

// Flip a +1 on somebody already seated: each row names the member and which
// way tapping them flips. Keyed on the roster row id like the kick picker —
// a row id cannot go stale into somebody else the way a re-typed handle can.
export async function plusOneView(env, chatId, bookingId) {
  const { booking, roster, tz } = await courtWithRoster(env, chatId, bookingId);
  if (!booking || !roster.length) return null;
  const rows = roster.map((player) => [{
    text: playerHeads(player) > 1
      ? `➖ ${player.name} +1 — back to one share`
      : `➕ ${player.name} — bring a friend, `
        + `${isHouseholdPlayer(env, player) ? 'plays free' : 'pays double'}`,
    callback_data: `sb:plus:${bookingId}:${player.id}`,
  }]);
  rows.push([{ text: '← Back', callback_data: `sb:pick:${bookingId}` }, CLOSE_BUTTON]);
  return {
    html: `👥 <b>+1 on ${escapeHtml(bookingLabel(booking, tz))}</b>\n\n`
      + 'A friend takes a slot and a share, both carried by whoever brings them.',
    replyMarkup: { inline_keyboard: rows },
  };
}

export async function removePlayerView(env, chatId, bookingId) {
  const { booking, roster, tz } = await courtWithRoster(env, chatId, bookingId);
  if (!booking || !roster.length) return null;
  const rows = roster.map((player) => [{
    text: `🚪 ${player.name}`,
    callback_data: `sb:kick:${bookingId}:${player.id}`,
  }]);
  rows.push([{ text: '← Back', callback_data: `sb:pick:${bookingId}` }, CLOSE_BUTTON]);
  return {
    html: `🚪 <b>Take somebody off ${escapeHtml(bookingLabel(booking, tz))}</b>`,
    replyMarkup: { inline_keyboard: rows },
  };
}

// One private note to everyone reachable on a roster, minus whoever acted —
// they already have their toast. Used for the changes that have no join-shaped
// wording: a cancelled court and a moved one. Dedup is by id, like
// notifyRosterOfChange, and the cleanup rows land in one batch.
//
// A private message nobody tapped for is the kind Telegram drops for somebody
// who is offline, and for these two that is how a person turns up at 9pm for
// a court that moved to 8. Until 26 Nov 2026 whoever the private copy did not
// reach was tagged in a silent group message instead, but the group is kept
// to the pinned messages, the next open court and its reminders, so the
// pinned board is where they see the change. Owner's call, in
// docs/known-gaps.md.
async function notifyRosterDirectly(env, chatId, roster, html, deleteAfter, excludeUserId = null) {
  const told = new Set();
  const cleanups = [];
  await Promise.all(roster.map(async (player) => {
    if (!player.user_id || player.user_id === excludeUserId || told.has(player.user_id)) return;
    told.add(player.user_id);
    await sendPrivately(env, chatId, html, player.user_id, deleteAfter,
      { replyMarkup: OK_MARKUP, cleanups });
  }));
  await saveCleanups(env, cleanups);
}

// The person taken off is told privately. Deliberately narrower than the
// join/leave notices: the rest of the court is not told a kick freed a slot —
// an asymmetry recorded in docs/known-gaps.md, not an oversight.
export async function notifyRemovedPlayer(env, chatId, player, booking, now = Date.now()) {
  if (!player.user_id) return;
  const tz = await getTimezone(env, chatId);
  // Joining closes when the court starts, so a player taken off during play
  // cannot put themselves back, and being told to try would be a dead end.
  const rejoin = booking.starts_at > now
    ? `\nTap ${boardButtonName(env, chatId)} on the pinned board if that was a mistake.`
    : '\nAsk a group admin if that was a mistake.';
  // The chat the admin acted in, for the same reason a join notice goes there.
  await sendPrivately(env, chatId,
    `🚪 You were taken off <b>${escapeHtml(courtName(booking))}</b> on ` +
    `${formatDate(booking.starts_at, tz)} · ${formatTime(booking.starts_at, tz)}.` + rejoin,
    player.user_id, endOfLocalDay(booking.starts_at, tz), { replyMarkup: OK_MARKUP });
}

// With the Mini App registered the pinned board carries 🎾 Courts rather than
// 🙋 Join, and pointing people at a button they cannot find is a dead end.
export function boardButtonName(env, chatId) {
  return miniAppLink(env, chatId) ? '🎾 Courts' : '🙋 Join';
}

// The board names who is on a court only once it is full, so the whole roster
// hears when a slot changes hands: the others that it happened, and whoever tapped as a
// confirmation they can read after the toast has gone. Leaving is told the same
// way as joining — a freed slot is news to the people still on the court, and
// silence would read as the tap not having worked.
//
// Everything goes to the chat the tap came from, not the chat each roster row
// was created in. An ephemeral message is only visible in the chat it is posted
// to, and with DATA_CHAT_ID a roster spans groups, so honouring a row's own
// chat_id delivered notices into whichever group that member was first seen in
// — correct by the letter, invisible to somebody reading the other one.
//
// heads is the size of the row that changed hands, which only an admin seating
// somebody with a friend ever makes 2. It is passed rather than read back off
// the roster because that would rest on the seated player resolving to the same
// slug their row was written under, which is exactly what rememberPlayer moves.
export async function notifyRosterOfChange(
  env, chatId, booking, from, action, heads = 1,
  { callbackQueryId = null, tellActor = true, confirmActor = null, panelId = null, undo = null,
    actorRevision = null, burstId = null, recovery = false } = {}
) {
  // Loud, not lenient: an unrecognised action falling through to one of the
  // messages would announce something that did not happen. 'added' is an
  // admin seating somebody — for them and the roster it reads like a join,
  // but the wording says who did it was not them.
  if (!['joined', 'left', 'added', 'plus', 'minus'].includes(action)) {
    throw new Error(`notifyRosterOfChange: unknown action "${action}"`);
  }
  const actor = identity(from);
  burstId ||= crypto.randomUUID().replaceAll('-', '').slice(0, 24);
  const expiresAt = booking.starts_at > Date.now() ? booking.starts_at : booking.ends_at;
  let tz, roster;
  try {
    // Production mutations return this version from their transaction, so a
    // failed preparation read cannot lose the action's ordering fence.
    const currentRevision = (await actorRevisionStatement(env, booking.id, actor.userId, actor.slug).first())?.revision ?? 0;
    if (actorRevision != null && actorRevision !== currentRevision) return { allTold: false, obsolete: true };
    actorRevision ??= currentRevision;
    [tz, roster] = await Promise.all([getTimezone(env, chatId), rosterFor(env, booking.id)]);
  } catch (error) {
    if (recovery) throw error;
    const queued = await recoverRosterNoticeBurst(env, { burstId, chatId, booking, from, action, heads,
      tellActor, undo, actorRevision, actorSlug: actor.slug, expiresAt,
      bookingKey: `${booking.court}|${booking.starts_at}|${booking.ends_at}|${booking.reminder_generation || 0}` });
    if (!queued) throw error;
    return { allTold: false, queued: true };
  }
  const courtDetails = `${escapeHtml(courtName(booking))}\n`
    + `${shortDate(booking.starts_at, tz)} · `
    + `${compactTimeRange(booking.starts_at, booking.ends_at, tz)}`;
  const where = `${courtDetails} · `
    + `${slotsLabel(roster, booking.capacity || DEFAULT_CAPACITY)}\n`
    + `👥 ${playerTags(roster)}`;
  // The sponsor hears about both shares from the bot itself, not first from
  // the tab: a doubled charge nobody warned them about reads as a mistake.
  const name = escapeHtml(actor.name);
  // The organiser and household never reach the tab, so for them a +1 is free
  // and talk of shares would be wrong.
  const unbilled = isHouseholdPlayer(env, actor);
  const twoShares = unbilled
    ? '\nYour +1 plays free — nobody is charged for them.'
    : '\nYour +1 plays on your tab — this court counts as two shares for you.';
  const toOthers = {
    joined: `🙋 <b>${name}</b> joined ${where}`,
    left: `🚪 <b>${name}</b> left ${where}`,
    added: `➕ <b>${name}</b>${heads > 1 ? ' (+1)' : ''}`
      + ` ${heads > 1 ? 'were' : 'was'} seated on ${where}`,
    plus: `👥 <b>${name}</b> is bringing a friend to ${where}`,
    minus: `👥 <b>${name}</b> is no longer bringing a friend to ${where}`,
  }[action];
  const toActor = {
    joined: `✅ <b>You are on</b> ${where}` + (heads > 1 ? twoShares : ''),
    left: `🚪 <b>You are off</b> ${where}`,
    added: `✅ <b>You are on</b> ${where}` + (heads > 1 ? twoShares : ''),
    plus: `👥 <b>Your +1 is on</b> ${where}${twoShares}`,
    minus: `👥 <b>Your +1 is off</b> ${where}${unbilled ? '' : '\nBack to one share for you.'}`,
  }[action];
  // The actor's copy is planned first whichever way the slot went — a leaver's
  // row is already deleted, so the roster could never produce it, and one path
  // for both actions beats two that must agree. Dedup is by id, not slug: one
  // person can briefly hold two roster rows while their username is still
  // being merged, and two copies of this would be a bug.
  const told = new Set();
  const sends = [];
  // The actor gets a confirmation even when they used the Mini App. The
  // app also holds its own visible confirmation if Telegram cannot deliver.
  if (actor.userId) told.add(actor.userId);
  if (actor.userId && tellActor) {
    sends.push({
      isActor: true, userId: actor.userId, html: toActor, callbackQueryId,
    });
  }
  // A row with no id under another slug is someone seeded from config who has
  // never posted: unreachable, which the caller's toast should not paper over.
  let unreachable = false;
  for (const player of roster) {
    if (player.user_id && !told.has(player.user_id)) {
      told.add(player.user_id);
      sends.push({ isActor: false, userId: player.user_id, html: toOthers });
    } else if (!player.user_id && player.slug !== actor.slug) {
      unreachable = true;
    }
  }
  // Each send is claimed durably first. Independent recipients still go out
  // together, with their optional cleanup records committed in one batch.
  const deleteAfter = endOfLocalDay(booking.starts_at, tz);
  const cleanups = [];
  const outcomes = await Promise.all(sends.map(async (send) => {
    const replyMarkup = send.isActor && ['joined', 'left'].includes(action)
      ? { inline_keyboard: [
        ...(undo ? [[{ text: '↩️ Undo', callback_data: `sb:undo:${undo}` }]] : []),
        [{ text: '🎾 Courts', callback_data: 'sb:join' }, ...OK_MARKUP.inline_keyboard[0]],
      ] }
      : OK_MARKUP;
    // A tap inside a private court list can confirm in that same message.
    // If Telegram refuses the edit, still send the actor their receipt.
    if (send.isActor && confirmActor) {
      const claim = !panelId || await claimSlotPanel(env, chatId, actor.userId, panelId, booking.id, burstId)
        .catch(() => false);
      if (claim) {
        try {
          const outcome = await editSlotPanel();
          if (outcome) return outcome;
        } finally {
          if (panelId) await env.DB.prepare(`UPDATE slot_panel_claims SET lease_until = 0
            WHERE chat_id = ? AND user_id = ? AND panel_id = ? AND owner = ?`)
            .bind(chatId, actor.userId, String(panelId), burstId).run().catch(() => {});
        }
      }
    }
    async function editSlotPanel() {
      const current = () => currentPanelMove(env, chatId, booking, actor, actorRevision, expiresAt, undo);
      // Another surface may have changed the seat while we prepared the
      // roster or while Telegram was applying this edit.
      let edited = false;
      try {
        if (!await current()) return { isActor: true, outcome: 'obsolete' };
        const view = { html: send.html, replyMarkup };
        try {
          await confirmActor(view);
        } catch (error) {
          if (!error.ambiguous) throw error;
          // Reapply the identical edit once while holding the panel lease.
          // Telegram's "not modified" confirms that the first request landed.
          if (await current().catch(() => false)) {
            try { await confirmActor(view); }
            catch {
              // Even a definite rejection of the retry says nothing about
              // delivery of the original edit. Do not duplicate its Undo.
              return { isActor: true, outcome: 'uncertain' };
            }
          }
        }
        edited = true;
      } catch (error) {
        console.log(`Slot confirmation edit failed: ${error.stack || error}`);
      }
      if (edited) {
        // Read failure alone is not evidence that a delivered Undo expired.
        const valid = await current().catch(() => current()).catch(() => null);
        if (valid !== false) return { isActor: true, outcome: 'private' };
        await confirmActor({ html: 'This confirmation is out of date. Open Courts to check your slot.',
          replyMarkup: { inline_keyboard: [[{ text: 'Courts', callback_data: 'sb:join' }]] } });
        return { isActor: true, outcome: 'obsolete' };
      }
    }
    return { isActor: send.isActor,
      outcome: await queuePrivateNotice(env, {
        id: rosterNoticeId(burstId, send.userId), actorRevision, recovery,
        actorKey: privateNoticeActorKey(actor.userId, actor.slug),
        chatId, bookingId: booking.id, userId: send.userId, actorId: actor.userId || 0,
        allowAbsent: send.isActor, replyMarkup, deleteAfter, cleanups,
        // The roster can change before a retry. Persist only stable details.
        html: send.html.replace(where, () => courtDetails), immediateHtml: send.html,
        bookingKey: `${booking.court}|${booking.starts_at}|${booking.ends_at}|${booking.reminder_generation || 0}`,
        expiresAt: Math.min(deleteAfter, booking.starts_at > Date.now() ? booking.starts_at : booking.ends_at),
        undoToken: send.isActor ? undo : null,
        callbackQueryId: send.isActor ? send.callbackQueryId : null,
      }),
    };
  }).map((job) => job.catch((error) => ({ error }))));
  await saveCleanups(env, cleanups);
  const failed = outcomes.find((outcome) => outcome.error);
  if (failed) throw failed.error;
  // Admin actions report whether their subject and the rest of the court were
  // actually reached rather than claiming success for a refused private send.
  return {
    allTold: Boolean(actor.userId) && !unreachable
      && outcomes.every((send) => send.outcome === 'private'),
  };
}

async function claimSlotPanel(env, chatId, userId, panelId, bookingId, owner) {
  const now = Date.now();
  const result = await env.DB.prepare(`INSERT INTO slot_panel_claims
    (chat_id,user_id,panel_id,booking_id,owner,lease_until)
    SELECT ?,?,?,id,?,? FROM bookings WHERE id = ? AND chat_id = ?
    ON CONFLICT(chat_id,user_id,panel_id) DO UPDATE SET
      owner = excluded.owner, lease_until = excluded.lease_until
    WHERE booking_id = excluded.booking_id AND lease_until <= ?`)
    .bind(chatId, userId, String(panelId), owner, now + 60000, bookingId, dataChatId(env, chatId), now).run();
  return result.meta.changes > 0;
}

export async function deletePanelView(env, chatId, bookingId, now = Date.now(), { fromReceipt = false } = {}) {
  const booking = await openBooking(env, chatId, bookingId);
  if (!booking) return null;
  const tz = await getTimezone(env, chatId);
  // Only an admin reaches this panel once the court is in play, and the money
  // is the part that is easy to miss: the charge is written when the booking
  // expires, so deleting it now is deleting everybody's share of it.
  return {
    html: `🗑 <b>Delete ${escapeHtml(bookingLabel(booking, tz))}?</b>`
      + (booking.starts_at <= now
        ? '\n\n⚠️ This court is in progress. Deleting it means nobody is charged for it.'
        : ''),
    replyMarkup: { inline_keyboard: [
      [{ text: '🗑 Confirm delete', callback_data: `sb:cancel:${booking.id}` }],
      [{
        text: '← Keep booking',
        callback_data: fromReceipt ? `sb:keep:${booking.id}` : `sb:pick:${booking.id}`,
      }, CLOSE_BUTTON],
    ] },
  };
}

export async function restoreBoardButtons(env, chatId, messageId, now = Date.now()) {
  const bookings = await activeBookings(env, chatId, now);
  return editReplyMarkup(env, chatId, messageId, boardButtons(env, chatId, bookings));
}

// A headline can depend on the court: the day's reminder for a morning court
// goes out the evening before, and says so.
//
// The part above the roster is kept with the sent reminder, so the roster line
// can be redrawn under it when somebody joins or leaves afterwards.
function reminderHead(booking, headline, tz) {
  const text = typeof headline === 'function' ? headline(booking, tz) : headline;
  return `🎾 <b>${escapeHtml(text)}</b>\n` +
    `${escapeHtml(courtName(booking))} · ${formatDate(booking.starts_at, tz)} · ` +
    `${compactTimeRange(booking.starts_at, booking.ends_at, tz)}`;
}

function reminderBody(head, roster) {
  return head + (roster.length ? `\n👥 ${playerTags(roster)}` : '');
}

// A reminder is only useful on the day it is about, so it is queued for removal
// at the end of that local day rather than left in the chat.
function endOfLocalDay(epochMs, tz) {
  const parts = localParts(epochMs, tz);
  const next = new Date(Date.UTC(parts.y, parts.mo - 1, parts.d + 1));
  return zonedEpoch(
    next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, 0, tz
  );
}

// A court's reminder has done its job once the court ends. Telegram only tells
// a phone about a private message's deletion if it is online at that moment,
// so a midnight delete missed everyone asleep and their reminder stayed on
// screen. Court end is when people are far more likely to have Telegram open.
function reminderExpiry(booking, tz) {
  return Math.min(booking.ends_at, endOfLocalDay(booking.starts_at, tz));
}

function cleanupStatement(env, chatId, sent, receiverUserId, deleteAfter) {
  const messageId = sent.ephemeral_message_id || sent.message_id;
  if (!messageId) return null;
  return env.DB.prepare(
    `INSERT INTO sent_messages
      (chat_id, receiver_user_id, message_id, is_ephemeral, delete_after, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(
    chatId, receiverUserId || null, messageId,
    sent.ephemeral_message_id ? 1 : 0, deleteAfter, Date.now()
  );
}

async function scheduleCleanup(env, chatId, sent, receiverUserId, deleteAfter) {
  const statement = cleanupStatement(env, chatId, sent, receiverUserId, deleteAfter);
  await saveCleanups(env, statement ? [statement] : []);
}

async function saveCleanups(env, statements) {
  if (!statements.length) return;
  try {
    if (typeof env.DB.batch === 'function') await env.DB.batch(statements);
    else for (const statement of statements) await statement.run();
  } catch (error) {
    console.log(`Message cleanup record failed: ${error.stack || error}`);
  }
}

// What Telegram says when a person is out of reach for good rather than for
// now: blocked the bot, left the group, deleted the account, or was never
// somebody this bot could write to. Everything else — a timeout, a 429, a 500
// — is worth another go on the next tick.
const PERMANENT_REFUSAL = /blocked|not found|not a member|not_participant|forbidden|deactivated/i;

// The same, for a whole group: the bot was removed, the group was deleted, or
// it became a supergroup under a new id. None of it clears up on a retry.
const CHAT_GONE = /forbidden|chat not found|bot was kicked|bot is not a member|group chat was upgraded/i;

// A reminder edit that no retry can fix: the message was deleted, or it is
// no longer the bot's to edit.
const REMINDER_BEYOND_EDITING = /message to edit not found|message can.t be edited/i;

// Telegram falls back to an ordinary group message when it cannot deliver an
// ephemeral one. Anything addressed to one person — a receipt with the roster on
// it, a reminder, a removal notice — would then sit in the group instead, so the
// public copy is deleted and the caller decides what to do about the failure.
//
// A caller sending a burst can pass `cleanups`, an array the sent_messages row
// is pushed into instead of written, to be committed in one env.DB.batch —
// one subrequest for the burst rather than one INSERT per message.
//
// A refusal is told apart from a failure: 'failed' is worth retrying — a
// timeout, a 429, a Telegram hiccup — while 'refused' is Telegram saying this
// person cannot be reached at all, and retrying that is a request per minute
// that will never land. 'uncertain' is a send cut off by the timeout: it may
// have arrived, so it is neither sent again nor repeated in the group.
async function sendPrivately(env, chatId, html, userId, deleteAfter, options = {}) {
  const { cleanups, ...sendOptions } = options;
  const sent = await sendMessage(env, chatId, html, { ...sendOptions, receiverUserId: userId });
  if (!sent.ok && sent.timedOut) return 'uncertain';
  if (!sent.ok) {
    return PERMANENT_REFUSAL.test(String(sent.description || '')) ? 'refused' : 'failed';
  }
  if (sent.result && sent.result.ephemeral_message_id) {
    const statement = cleanupStatement(env, chatId, sent.result, userId, deleteAfter);
    if (cleanups && statement) cleanups.push(statement);
    else await saveCleanups(env, statement ? [statement] : []);
    return 'private';
  }
  if (sent.result && sent.result.message_id) {
    await removePublicCopy(env, chatId, sent.result.message_id);
  }
  return 'not-ephemeral';
}

// Reminders are group messages, one per court, tagging its roster. Until 22 Nov
// 2026 each player was reminded privately, but Telegram accepts an ephemeral
// send for somebody offline, reports it delivered, and drops it — and a cron
// reminder has no tap behind it to guarantee delivery, so the people asleep at
// 10am or busy at 7pm were exactly the ones it missed. The tags notify each
// player, even with the group muted, so the message is not silent. It is
// deleted when the court ends. The booking row lives under the data chat id,
// which may be no chat the bot can still post to, so it goes to a chat the bot
// is actually in.
//
// Answers 'sent'; 'uncertain' when a timeout, connection or response decoding
// failure hides whether it landed, so it is not sent again; 'refused' when the group itself is gone
// for good, which a retry every minute until the court starts would not fix;
// or 'failed', which is worth another go on the next tick.
//
// Every reminder follows its court's roster, including an empty one. There is
// no reliable distinction between a legacy booking and a modern empty court.
async function remindPublicly(env, booking, roster, headline, tz) {
  const chatId = reachableChat(env, { chat_id: booking.chat_id }, booking.chat_id);
  const head = reminderHead(booking, headline, tz);
  const sent = await sendMessage(env, chatId, reminderBody(head, roster));
  if (sent.ok && sent.result) {
    if (!sent.result.message_id) {
      await scheduleCleanup(env, chatId, sent.result, null, reminderExpiry(booking, tz));
      return 'sent';
    }
    const messageId = sent.result.message_id;
    const record = () => recordDeliveredReminder(env, chatId, booking, messageId,
      head, head.includes('Squash in 2 hours!') ? 2 : 1, reminderExpiry(booking, tz));
    try {
      await record();
    } catch (error) {
      console.log(`Reminder ${chatId}/${messageId} for booking ${booking.id} tracking exhausted: ${error.stack || error}`);
      // Only a positively removed new copy makes another send safe. Generic
      // forbidden/cannot-delete errors do not prove the message disappeared.
      const removed = await deleteMessage(env, chatId, messageId);
      if (removed.ok || /message (?:to delete )?not found|MESSAGE_NOT_FOUND|MESSAGE_ID_INVALID/i
        .test(String(removed.description || ''))) {
        return 'failed';
      }
      // The network roundtrip is an independent recovery opportunity after
      // the database outage. Preserve the known id; never repeat this send.
      try {
        await record();
      } catch (retryError) {
        console.log(`UNTRACKED reminder ${chatId}/${messageId} booking ${booking.id}; deletion unconfirmed; tracking recovery failed: ${retryError.stack || retryError}`);
        await enqueueReminderTracking(env, booking, chatId, messageId, head,
          head.includes('Squash in 2 hours!') ? 2 : 1, reminderExpiry(booking, tz));
        return 'untracked';
      }
    }
    await refreshReminders(env, booking.id);
    return 'sent';
  }
  if (sent.timedOut || sent.transportError) return 'uncertain';
  return CHAT_GONE.test(String(sent.description || '')) ? 'refused' : 'failed';
}

const reminderKey = booking => `${booking.court}|${booking.starts_at}|${booking.ends_at}|${booking.reminder_generation || 0}`;
const reminderSqlKey = alias => `${alias}.court || '|' || ${alias}.starts_at || '|' || ${alias}.ends_at || '|' || ${alias}.reminder_generation`;

async function recordDeliveredReminder(env, chatId, booking, messageId, head, phase, expiry) {
  const now = Date.now();
  const winner = `SELECT m.id FROM sent_messages m JOIN bookings b ON b.id = m.reminder_owner_id
    WHERE b.id = ? AND m.booking_id = b.id AND m.reminder_key = ${reminderSqlKey('b')}
    ORDER BY m.reminder_phase DESC, m.id DESC LIMIT 1`;
  let recorded = false;
  for (let attempt = 0; attempt < 3 && !recorded; attempt++) {
    try {
      const statements = [
        // A moved court's old reminder is unlinked from its roster. Its last
        // pointer still identifies it for retirement, including pre-upgrade rows.
        env.DB.prepare(`UPDATE sent_messages SET reminder_owner_id = ?
          WHERE reminder_owner_id IS NULL AND chat_id = ? AND is_ephemeral = 0
            AND message_id = (SELECT reminder_message_id FROM bookings WHERE id = ?)
            AND (booking_id IS NULL OR booking_id = ?)`)
          .bind(booking.id, chatId, booking.id, booking.id),
        env.DB.prepare(`INSERT INTO sent_messages
          (chat_id,receiver_user_id,message_id,is_ephemeral,delete_after,created_at,
           booking_id,reminder_head,reminder_owner_id,reminder_key,reminder_phase)
          SELECT ?,NULL,?,0,?,?,?,?,?,?,?
          WHERE NOT EXISTS (SELECT 1 FROM sent_messages WHERE chat_id = ? AND message_id = ?
            AND reminder_owner_id = ?)`)
          .bind(chatId, messageId, expiry, now, booking.id, head, booking.id, reminderKey(booking), phase,
            chatId, messageId, booking.id),
        // Ranking uses current durable rows and the current booking generation.
        // A delayed morning response cannot replace the two-hour reminder.
        env.DB.prepare(`UPDATE sent_messages SET delete_after = MIN(delete_after, ?), booking_id = NULL
          WHERE reminder_owner_id = ? AND id IS NOT (${winner})`)
          .bind(now, booking.id, booking.id),
        env.DB.prepare(`UPDATE bookings SET reminder_message_id =
          (SELECT message_id FROM sent_messages WHERE id = (${winner})) WHERE id = ?`)
          .bind(booking.id, booking.id),
        ...(phase === 2 ? [
          // A delivered two-hour reminder supersedes an earlier day's send,
          // including one safely rearmed by compensation in this same sweep.
          env.DB.prepare(`UPDATE bookings SET reminder_sent = 1 WHERE ${REMINDER_GENERATION_GUARD}`)
            .bind(...reminderGeneration(booking)),
          env.DB.prepare(`UPDATE booking_players SET reminder_sent = 1 WHERE booking_id = ?
            AND EXISTS (SELECT 1 FROM bookings WHERE ${REMINDER_GENERATION_GUARD})`)
            .bind(booking.id, ...reminderGeneration(booking)),
        ] : []),
      ];
      if (typeof env.DB.batch === 'function') await env.DB.batch(statements);
      else for (const statement of statements) await statement.run();
      recorded = true;
    } catch (error) {
      if (attempt === 2) throw error;
      console.log(`Reminder tracking transaction retry: ${error.message || error}`);
    }
  }
  // Retirement was committed before deletion. Cleanup failures here must not
  // be mistaken for an unrecorded new message and trigger compensation.
  try {
  const { results } = await env.DB.prepare(`SELECT id,chat_id,message_id FROM sent_messages
    WHERE reminder_owner_id = ? AND booking_id IS NULL AND delete_after <= ? ORDER BY id LIMIT 100`)
    .bind(booking.id, now).all();
  for (let start = 0; start < results.length; start += 6) {
    await Promise.all(results.slice(start, start + 6).map(async row => {
      const removed = await deleteMessage(env, row.chat_id, row.message_id);
      if (removed.ok || DELETE_SETTLED.test(String(removed.description || ''))) {
        await env.DB.prepare('DELETE FROM sent_messages WHERE id = ?').bind(row.id).run();
      }
    }));
  }
  } catch (error) {
    console.log(`Retired reminders for booking ${booking.id} cleanup deferred: ${error.stack || error}`);
  }
}

// Maintenance has no incoming update to tell it which chat it is running for, so
// each sweep is scoped the way handleUpdate is. Sharing mode files rows under
// DATA_CHAT_ID, which need not be one of the allowed chats itself. An empty or
// malformed allowlist must fail closed: interactive updates already refuse it,
// and maintenance must not keep charging historical chats behind their back.
function maintenanceChats(env) {
  const allowed = allowedChats(env);
  if (!allowed.length) return [];
  const shared = sharingData(env);
  return shared ? [...new Set([shared, ...allowed])] : allowed;
}

function chatScope(env, column) {
  const chats = maintenanceChats(env);
  if (!chats.length) return { sql: ' AND 1 = 0', args: [] };
  return { sql: ` AND ${column} IN (${chats.map(() => '?').join(', ')})`, args: chats };
}

// A row Telegram keeps failing on is kept and retried, but not forever: a day
// past its due time it is dropped anyway. These messages are about one day,
// so a call a minute for longer than that is not worth the message — and one
// wedged row would otherwise hold a place in every LIMIT 100 window from then
// on and starve the rows behind it.
const PURGE_GIVE_UP_MS = 24 * 60 * 60 * 1000;

async function purgeFinishedMessages(env, now) {
  let failures = 0;
  const chats = maintenanceChats(env);
  const ids = chats.map(() => '?').join(', ') || 'NULL';
  const { results } = await env.DB.prepare(
    `SELECT * FROM sent_messages WHERE delete_after <= ?
       AND (chat_id IN (${ids}) OR ${DIRECT_MESSAGE} OR ${SCREENSHOT_VIEW})
     ORDER BY delete_after LIMIT 100`
  ).bind(now, ...chats).all();
  // Six deletes at a time, which is as many connections as a Worker holds
  // open at once, and the rows that went in one statement at the end. One
  // delete and one row write after another made a full window two hundred
  // round trips.
  const gone = [];
  for (let start = 0; start < results.length; start += PURGE_PARALLEL) {
    await Promise.all(results.slice(start, start + PURGE_PARALLEL).map(async (row) => {
      try {
        // Forgetting the row on a timeout or a 429 leaves the message in the
        // chat forever, so the row is only dropped once the message is gone.
        const outcome = row.is_ephemeral
          ? await deleteEphemeralMessage(env, row.chat_id, row.receiver_user_id, row.message_id)
          : await deleteMessage(env, row.chat_id, row.message_id);
        const deleted = outcome.ok
          || DELETE_SETTLED.test(String(outcome.description || ''));
        // Dropped either way, but a message that is still in the chat should
        // leave a trace for whoever asks why it was never cleared.
        if (!outcome.ok && /can.t be deleted/i.test(String(outcome.description || ''))) {
          console.log(`Telegram refused to delete ${row.chat_id}/${row.message_id}; it stays in the chat`);
        }
        if (deleted || row.delete_after <= now - PURGE_GIVE_UP_MS) gone.push(row.id);
        else failures += 1;
      } catch (error) {
        failures += 1;
        console.log(`Reminder cleanup ${row.id} failed: ${error.stack || error}`);
      }
    }));
  }
  if (gone.length) {
    try {
      await env.DB.prepare(
        `DELETE FROM sent_messages WHERE id IN (${gone.map(() => '?').join(', ')})`
      ).bind(...gone).run();
    } catch (error) {
      failures += 1;
      console.log(`Reminder cleanup rows ${gone.join(', ')} failed: ${error.stack || error}`);
    }
  }
  return failures;
}

const PURGE_PARALLEL = 6;

// A reminder already in the group is rewritten when the court's roster changes,
// so somebody who joins after it went out is on it and somebody who leaves is
// not, without a second message. An edit notifies nobody, the newcomer
// included; their join confirmation already told them. One redraw per court at
// a time, each reading the roster when its turn comes, so two quick taps
// cannot land the older roster last. Never throws: the roster change it follows
// has already been saved and answered.
const REMINDER_EDIT_LEASE_MS = 60000; // Longer than Telegram's bounded 15-second request.
const REMINDER_EDIT_SEND_BUDGET_MS = 15000;

async function invalidateReminderRendering(env, messageRowId, bookingId) {
  // A lost lease holder may have overwritten the new owner's rendering.
  // Advancing the revision after that completion forces a fresh redraw even
  // when the newer owner already acknowledged its own snapshot.
  await env.DB.prepare(`UPDATE sent_messages SET reminder_revision = reminder_revision + 1,
    reminder_retry_at = 0 WHERE id = ? AND booking_id = ? AND reminder_head IS NOT NULL
      AND delete_after > ?`).bind(messageRowId, bookingId, Date.now()).run();
}

export function refreshReminders(env, bookingId) {
  return serializedRedraw(env.DB, `reminders:${bookingId}`, bookingId, async () => {
    try {
      const chats = allowedChats(env);
      if (!chats.length) return;
      const served = `chat_id IN (${chats.map(() => '?').join(',')})
        AND EXISTS (SELECT 1 FROM bookings b WHERE b.id = sent_messages.booking_id
          AND b.chat_id = COALESCE(?, sent_messages.chat_id))`;
      const { results } = await env.DB.prepare(
        `SELECT id FROM sent_messages WHERE booking_id = ? AND reminder_head IS NOT NULL
          AND delete_after > ? AND ${served}`
      ).bind(bookingId, Date.now(), ...chats, sharingData(env)).all();
      for (const candidate of results) {
        const token = crypto.randomUUID();
        const now = Date.now();
        // The durable lease precedes both roster and revision reads. Other
        // Workers cannot send an older drawing while this one is in flight.
        const claimed = await env.DB.prepare(`UPDATE sent_messages SET reminder_edit_token = ?,
          reminder_edit_until = ?, reminder_synced_revision = MIN(reminder_synced_revision, reminder_revision - 1)
          WHERE id = ? AND booking_id = ? AND delete_after > ? AND reminder_edit_until <= ?`)
          .bind(token, now + REMINDER_EDIT_LEASE_MS, candidate.id, bookingId, now, now).run();
        if (!claimed.meta.changes) continue;
        let editAttempted = false;
        try {
          const row = await env.DB.prepare(`SELECT * FROM sent_messages WHERE id = ? AND reminder_edit_token = ?`)
            .bind(candidate.id, token).first();
          if (!row) continue;
          const roster = await rosterFor(env, bookingId);
          // Database responses can consume most of the original lease. Renew
          // after every read and check its remaining time after the awaited
          // renewal, before making any Telegram side effect.
          const renewedUntil = Date.now() + REMINDER_EDIT_LEASE_MS;
          const renewed = await env.DB.prepare(`UPDATE sent_messages SET reminder_edit_until = ?
            WHERE id = ? AND booking_id = ? AND reminder_edit_token = ? AND delete_after > ?
              AND chat_id = ? AND ${served}`)
            .bind(renewedUntil, row.id, bookingId, token, Date.now(), row.chat_id, ...chats, sharingData(env)).run();
          if (!renewed.meta.changes || renewedUntil - Date.now() < REMINDER_EDIT_SEND_BUDGET_MS) continue;
          editAttempted = true;
          const edited = await editMessage(env, row.chat_id, row.message_id,
            reminderBody(row.reminder_head, roster));
          const refusal = String(edited.description || '');
          // Deleted in the group, or no longer the bot's to edit: no retry
          // will ever land, so it is acknowledged as drawn rather than
          // retried every minute until the court ends.
          if (!edited.ok && REMINDER_BEYOND_EDITING.test(refusal)) {
            console.log(`Reminder ${row.chat_id}/${row.message_id} can no longer be edited: ${refusal}`);
          } else if (!edited.ok && !/not modified/i.test(refusal)) {
            console.log(`Reminder ${row.chat_id}/${row.message_id} not updated: ${edited.description}`);
            const released = await env.DB.prepare(`UPDATE sent_messages SET reminder_retry_at = ?,
              reminder_edit_token = NULL, reminder_edit_until = 0
              WHERE id = ? AND reminder_edit_token = ?`)
              .bind(Date.now() + 60000, row.id, token).run();
            if (!released.meta.changes) await invalidateReminderRendering(env, row.id, bookingId);
            continue;
          }
          // A stale lease holder cannot acknowledge or unlock a new owner's
          // work; a concurrent roster change remains a newer pending revision.
          const acknowledged = await env.DB.prepare(`UPDATE sent_messages SET reminder_synced_revision = ?, reminder_retry_at = 0,
            reminder_edit_token = NULL, reminder_edit_until = 0 WHERE id = ? AND reminder_edit_token = ?`)
            .bind(row.reminder_revision, row.id, token).run();
          if (!acknowledged.meta.changes) await invalidateReminderRendering(env, row.id, bookingId);
        } catch (error) {
          // Retain the lease on an interrupted/read/ack failure. Its expiry is
          // a durable retry deadline and prevents another overlapping edit.
          console.log(`Reminder redraw ${candidate.id} failed: ${error.stack || error}`);
          if (editAttempted) {
            await invalidateReminderRendering(env, candidate.id, bookingId)
              .catch((failure) => console.log(`Reminder ${candidate.id} reconciliation could not be queued: ${failure.stack || failure}`));
          }
        }
      }
    } catch (error) {
      console.log(`Reminder update for booking ${bookingId} failed: ${error.stack || error}`);
    }
  });
}

// Pending revisions are written by the roster mutation's database trigger, so
// even an interrupted webhook leaves the repair durable. Bound each sweep and
// scope both the booking and physical message chat to the served data.
async function retryReminderEdits(env, now) {
  const chats = allowedChats(env);
  if (!chats.length) return 0;
  const { results } = await env.DB.prepare(
    `SELECT m.booking_id FROM sent_messages m JOIN bookings b ON b.id = m.booking_id
     WHERE m.reminder_head IS NOT NULL AND m.reminder_revision > m.reminder_synced_revision
       AND m.delete_after > ? AND m.reminder_retry_at <= ? AND m.reminder_edit_until <= ?
       AND m.chat_id IN (${chats.map(() => '?').join(',')})
       AND b.chat_id = COALESCE(?, m.chat_id)
     GROUP BY m.booking_id ORDER BY MIN(m.reminder_retry_at), m.booking_id LIMIT 100`
  ).bind(now, now, now, ...chats, sharingData(env)).all();
  // Six court redraws at a time keeps Telegram connections bounded.
  for (let start = 0; start < results.length; start += PURGE_PARALLEL) {
    await Promise.all(results.slice(start, start + PURGE_PARALLEL)
      .map((row) => refreshReminders(env, row.booking_id)));
  }
  return 0;
}

// An explicit admin refresh also reconciles reminders left by an older
// deployment or by a roster edit Telegram could not apply at the time.
export async function refreshChatReminders(env, chatId) {
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT m.booking_id FROM sent_messages m
     JOIN bookings b ON b.id = m.booking_id
     WHERE b.chat_id = ? AND m.chat_id = ? AND m.reminder_head IS NOT NULL`
  ).bind(dataChatId(env, chatId), chatId).all();
  await Promise.all(results.map((row) => refreshReminders(env, row.booking_id)));
}

// Eligible players identify due courts. Each phase is claimed once per court,
// with its current roster captured inside the same transaction.
async function sendClaimedReminders(env, now, column, headline) {
  const scope = chatScope(env, 'b.chat_id');
  // Rosters are seeded with their flags unspent, so the booking-level flag is
  // what suppresses a reminder for a court booked inside its own window. A
  // player who joined after the reminder was due has their join confirmation
  // and is skipped: otherwise somebody joining a 9pm court at 8:30 got "in 2
  // hours" and "today" on top of it, both overdue, in the same minute.
  const { results } = await env.DB.prepare(
    `SELECT p.id AS player_row_id, p.user_id AS player_user_id, p.chat_id AS player_chat_id,
            b.*
     FROM booking_players AS p
     JOIN bookings AS b ON b.id = p.booking_id
     WHERE p.${column}_sent = 0 AND b.${column}_sent = 0
       AND p.created_at <= b.${column}_at
       AND b.${column}_at <= ? AND b.starts_at > ?${scope.sql}
     ORDER BY b.${column}_at, p.id LIMIT 200`
  ).bind(now, now, ...scope.args).all();

  // Group eligible players so each court gets one public reminder.
  const courts = new Map();
  for (const row of results) {
    if (!courts.has(row.id)) courts.set(row.id, []);
    courts.get(row.id).push(row);
  }
  let failures = 0;
  for (const rows of courts.values()) {
    try {
      failures += await remindCourt(env, rows, column, headline);
    } catch (error) {
      failures += 1;
      console.log(`${column} reminders for booking ${rows[0].id} failed: ${error.stack || error}`);
    }
  }
  return failures;
}

// Both the phase deadlines and the court's identity form the generation. A
// stale sweep may neither consume nor hand back a rescheduled court's flags.
const reminderGeneration = booking => [booking.id, booking.chat_id, String(booking.court),
  booking.starts_at, booking.ends_at, booking.reminder_at, booking.pre_reminder_at, booking.reminder_generation || 0];
const REMINDER_GENERATION_GUARD = 'id = ? AND chat_id = ? AND court = ? AND starts_at = ? AND ends_at = ? AND reminder_at = ? AND pre_reminder_at = ? AND reminder_generation = ?';

const reminderRecoveryBooking = booking => ({
  id: booking.id, chat_id: booking.chat_id, court: String(booking.court),
  starts_at: booking.starts_at, ends_at: booking.ends_at,
  reminder_at: booking.reminder_at, pre_reminder_at: booking.pre_reminder_at,
  reminder_generation: booking.reminder_generation || 0,
});

async function enqueueReminderRelease(env, booking, column, claimToken) {
  if (!env.REMINDER_RECOVERY || typeof env.REMINDER_RECOVERY.send !== 'function') return false;
  try {
    await env.REMINDER_RECOVERY.send({ type: 'release', column, claimToken,
      booking: reminderRecoveryBooking(booking) });
    return true;
  } catch (error) {
    console.log(`Reminder recovery enqueue ${column} booking ${booking.id} token ${claimToken} failed: ${error.stack || error}`);
    return false;
  }
}

async function enqueueReminderTracking(env, booking, chatId, messageId, head, phase, expiry) {
  if (!env.REMINDER_RECOVERY || typeof env.REMINDER_RECOVERY.send !== 'function') return false;
  try {
    await env.REMINDER_RECOVERY.send({ type: 'track', booking: reminderRecoveryBooking(booking),
      chatId, messageId, head, phase, expiry });
    return true;
  } catch (error) {
    console.log(`Reminder tracking recovery enqueue ${chatId}/${messageId} booking ${booking.id} failed: ${error.stack || error}`);
    return false;
  }
}

async function retireRecoveredReminder(env, body) {
  const now = Date.now();
  // Persist the exact known id before attempting deletion, so an uncertain
  // delete remains due in ordinary cleanup after the Queue job is handled.
  const statements = [
    env.DB.prepare(`INSERT INTO sent_messages
      (chat_id,receiver_user_id,message_id,is_ephemeral,delete_after,created_at,
       booking_id,reminder_head,reminder_owner_id,reminder_key,reminder_phase)
      SELECT ?,NULL,?,0,?,?,NULL,?,?,?,?
      WHERE NOT EXISTS (SELECT 1 FROM sent_messages WHERE chat_id = ? AND message_id = ?
        AND reminder_owner_id = ?)`)
      .bind(body.chatId, body.messageId, Math.min(body.expiry, now), now, body.head,
        body.booking.id, reminderKey(body.booking), body.phase, body.chatId, body.messageId, body.booking.id),
    env.DB.prepare(`UPDATE sent_messages SET booking_id = NULL, delete_after = MIN(delete_after, ?)
      WHERE chat_id = ? AND message_id = ? AND reminder_owner_id = ?`)
      .bind(now, body.chatId, body.messageId, body.booking.id),
  ];
  if (typeof env.DB.batch === 'function') await env.DB.batch(statements);
  else for (const statement of statements) await statement.run();
  const removed = await deleteMessage(env, body.chatId, body.messageId);
  if (removed.ok || DELETE_SETTLED.test(String(removed.description || ''))) {
    await env.DB.prepare(`DELETE FROM sent_messages
      WHERE chat_id = ? AND message_id = ? AND reminder_owner_id = ?`)
      .bind(body.chatId, body.messageId, body.booking.id).run();
  }
}

// Queue bodies contain schedule fields only, never names, rosters or actors.
// Returning acknowledges invalid/stale/replayed work; database failures throw
// so the Queue can retain and retry it independently of the original Worker.
export async function consumeReminderRecovery(env, body) {
  if (!body || !['release', 'track'].includes(body.type)) return;
  const booking = body.booking;
  if (!booking || typeof booking.court !== 'string' || !booking.court.length
    || !Number.isSafeInteger(booking.id) || booking.id <= 0
    || !Number.isSafeInteger(booking.chat_id) || !maintenanceChats(env).includes(booking.chat_id)
    || !['starts_at', 'ends_at', 'reminder_at', 'pre_reminder_at', 'reminder_generation']
      .every(key => Number.isSafeInteger(booking[key])) || booking.reminder_generation < 0) return;
  if (body.type === 'release') {
    if (!['reminder', 'pre_reminder'].includes(body.column) || typeof body.claimToken !== 'string'
      || !body.claimToken.length || body.claimToken.length > 128) return;
    await releaseReminder(env, booking, body.column, body.claimToken);
    return;
  }
  if (!Number.isSafeInteger(body.chatId) || !maintenanceChats(env).includes(body.chatId)
    || !Number.isSafeInteger(body.messageId) || body.messageId <= 0
    || typeof body.head !== 'string' || !body.head.length || body.head.length > 4096
    || ![1, 2].includes(body.phase) || !Number.isSafeInteger(body.expiry) || body.expiry <= 0) return;
  if (body.expiry <= Date.now()) {
    await retireRecoveredReminder(env, body);
    return;
  }
  // Recording atomically ranks the known message against the current booking
  // generation. Moved/cancelled copies are retired instead of being reattached.
  await recordDeliveredReminder(env, body.chatId, booking, body.messageId, body.head, body.phase, body.expiry);
  await refreshReminders(env, booking.id);
}

async function claimReminder(env, booking, column, empty = false) {
  const claimToken = crypto.randomUUID();
  const eligible = empty
    ? 'NOT EXISTS (SELECT 1 FROM booking_players p WHERE p.booking_id = bookings.id)'
    : `EXISTS (SELECT 1 FROM booking_players p WHERE p.booking_id = bookings.id
        AND p.${column}_sent = 0 AND p.created_at <= bookings.${column}_at)`;
  try {
    const claim = env.DB.prepare(`UPDATE bookings SET ${column}_sent = 1, ${column}_claim_token = ?
      WHERE ${REMINDER_GENERATION_GUARD} AND ${column}_sent = 0 AND ${eligible}`)
      .bind(claimToken, ...reminderGeneration(booking));
    if (typeof env.DB.batch === 'function') {
      const [claimed, , roster] = await env.DB.batch([claim,
        env.DB.prepare(`UPDATE booking_players SET ${column}_sent = 1
          WHERE booking_id = ? AND changes() = 1
            AND EXISTS (SELECT 1 FROM bookings WHERE ${REMINDER_GENERATION_GUARD}
              AND ${column}_sent = 1 AND ${column}_claim_token = ?)`)
          .bind(booking.id, ...reminderGeneration(booking), claimToken),
        env.DB.prepare('SELECT * FROM booking_players WHERE booking_id = ? ORDER BY id').bind(booking.id),
      ]);
      return claimed.meta.changes ? { claimToken, roster: roster.results } : null;
    }
    const claimed = await claim.run();
    if (!claimed.meta.changes) return null;
    await env.DB.prepare(`UPDATE booking_players SET ${column}_sent = 1 WHERE booking_id = ?
      AND EXISTS (SELECT 1 FROM bookings WHERE ${REMINDER_GENERATION_GUARD}
        AND ${column}_sent = 1 AND ${column}_claim_token = ?)`)
      .bind(booking.id, ...reminderGeneration(booking), claimToken).run();
    return { claimToken, roster: empty ? [] : await rosterFor(env, booking.id) };
  } catch (error) {
    // A failed response need not mean a rolled-back transaction. The locally
    // generated token identifies exactly our claim, even after a lost answer.
    try {
      const current = await env.DB.prepare(`SELECT ${column}_sent AS spent, ${column}_claim_token AS token
        FROM bookings WHERE ${REMINDER_GENERATION_GUARD}`)
        .bind(...reminderGeneration(booking)).first();
      if (current?.token === claimToken && current.spent) {
        return { claimToken, roster: await rosterFor(env, booking.id) };
      }
      // A readable different token proves this Worker owns no claim to send.
      if (!current || current.token !== claimToken) {
        console.log(`Reminder claim ${column} booking ${booking.id} did not persist our token: ${error.stack || error}`);
        return null;
      }
    } catch (readError) {
      console.log(`Reminder claim ${column} booking ${booking.id} token ${claimToken} ownership unresolved: ${readError.stack || readError}`);
    }
    await enqueueReminderRelease(env, booking, column, claimToken);
    throw error;
  }
}

async function releaseReminder(env, booking, column, claimToken) {
  // Another sweep can deliver the two-hour phase while this morning send is
  // in flight. Its durable supersession must survive a late morning failure.
  const superseded = column === 'reminder'
    ? `AND NOT EXISTS (SELECT 1 FROM sent_messages m WHERE m.booking_id = bookings.id
        AND m.reminder_owner_id = bookings.id AND m.reminder_phase = 2
        AND m.reminder_key = ${reminderSqlKey('bookings')})`
    : '';
  const batch = typeof env.DB.batch === 'function';
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const statements = [
        env.DB.prepare(`UPDATE bookings SET ${column}_sent = 0, ${column}_claim_token = NULL
          WHERE ${REMINDER_GENERATION_GUARD} AND ${column}_claim_token = ? ${superseded}`)
          .bind(...reminderGeneration(booking), claimToken),
        env.DB.prepare(`UPDATE booking_players SET ${column}_sent = 0 WHERE booking_id = ?
          ${batch ? 'AND changes() = 1' : ''}
          AND EXISTS (SELECT 1 FROM bookings WHERE ${REMINDER_GENERATION_GUARD}
            AND ${column}_sent = 0 AND ${column}_claim_token IS NULL)`)
          .bind(booking.id, ...reminderGeneration(booking)),
      ];
      if (batch) await env.DB.batch(statements);
      else if ((await statements[0].run()).meta.changes) await statements[1].run();
      return;
    } catch (error) {
      console.log(`Reminder release ${column} booking ${booking.id} generation ${booking.reminder_generation || 0} attempt ${attempt + 1} failed: ${error.stack || error}`);
      if (attempt === 2) throw error;
    }
  }
}

async function remindCourt(env, rows, column, headline) {
  const booking = rows[0];
  const tz = await getTimezone(env, booking.player_chat_id || booking.chat_id);
  const { claimToken, roster } = await claimReminder(env, booking, column) || {};
  if (!claimToken) return 0;
  const outcome = await remindPublicly(env, booking, roster, headline, tz);
  if (outcome === 'failed') {
    await enqueueReminderRelease(env, booking, column, claimToken);
    await releaseReminder(env, booking, column, claimToken);
    return 1;
  }
  if (outcome === 'untracked') return 1;
  if (outcome === 'uncertain' || outcome === 'refused') {
    console.log(`${column} reminder for booking ${booking.id} ${outcome === 'refused'
      ? 'refused by Telegram' : 'delivery uncertain, may have arrived'}; not retried`);
  }
  return 0;
}

// Empty courts still receive one tracked reminder. A booker can have left just
// like any other player, so inventing a booker roster here would tag a leaver.
async function remindRosterlessBookings(env, now, column, headline) {
  const scope = chatScope(env, 'b.chat_id');
  const { results } = await env.DB.prepare(
    `SELECT * FROM bookings AS b
     WHERE b.${column}_sent = 0 AND b.${column}_at <= ? AND b.starts_at > ?${scope.sql}
       AND NOT EXISTS (SELECT 1 FROM booking_players WHERE booking_id = b.id)
     ORDER BY b.${column}_at LIMIT 100`
  ).bind(now, now, ...scope.args).all();

  let failures = 0;
  for (const booking of results) {
    try {
      // Reads that can fail belong before the irreversible send claim.
      const tz = await getTimezone(env, booking.chat_id);
      const { claimToken, roster } = await claimReminder(env, booking, column, true) || {};
      if (!claimToken) continue;
      const outcome = await remindPublicly(env, booking, roster, headline, tz);
      if (outcome === 'failed') {
        await enqueueReminderRelease(env, booking, column, claimToken);
        await releaseReminder(env, booking, column, claimToken);
        failures += 1;
      } else if (outcome === 'untracked') {
        failures += 1;
      } else if (outcome === 'uncertain' || outcome === 'refused') {
        console.log(`${column} reminder ${booking.id} ${outcome === 'refused'
          ? 'refused by Telegram' : 'delivery uncertain, may have arrived'}; not retried`);
      }
    } catch (error) {
      failures += 1;
      console.log(`${column} reminder ${booking.id} failed: ${error.stack || error}`);
    }
  }
  return failures;
}

async function sendReminders(env, now, column, headline) {
  return (await sendClaimedReminders(env, now, column, headline))
    + (await remindRosterlessBookings(env, now, column, headline));
}

function sendDueReminders(env, now) {
  return sendReminders(env, now, 'reminder', (booking, tz) =>
    (isSameLocalDay(now, booking.starts_at, tz) ? 'Squash today!' : 'Squash tomorrow!'));
}

function sendPreReminders(env, now) {
  return sendReminders(env, now, 'pre_reminder', 'Squash in 2 hours!');
}

async function removeExpiredBookings(env, now) {
  const scope = chatScope(env, 'chat_id');
  const { results: expired } = await env.DB.prepare(
    `SELECT * FROM bookings WHERE ends_at <= ?${scope.sql} ORDER BY chat_id, id`
  ).bind(now, ...scope.args).all();
  // Retention also applies to groups removed from the allowlist.
  await env.DB.prepare(
    `UPDATE bookings SET screenshot_file_id = NULL, screenshot_kind = NULL, screenshot_chat_id = NULL
     WHERE ends_at <= ? AND screenshot_file_id IS NOT NULL`
  ).bind(now).run();
  const chatIds = [...new Set(expired.map((booking) => booking.chat_id))];
  let failures = 0;
  for (const chatId of chatIds) {
    // The money comes first and in its own scope. A board that cannot be pinned
    // — deleted message, revoked permission — used to throw here and silently
    // stop every charge from that point on.
    let charged = 0;
    for (const booking of expired.filter((row) => row.chat_id === chatId)) {
      try {
        // The court has been played by now, so this is the moment the tab moves.
        charged += await chargeBooking(env, booking, await rosterFor(env, booking.id));
        const deleted = await env.DB.prepare(
          'DELETE FROM bookings WHERE id = ? AND chat_id = ? AND ends_at <= ?'
        ).bind(booking.id, chatId, now).run();
        // trg_bookings_delete_dependants takes the roster with the booking.
        if (deleted.meta.changes) {
          await recordAudit(
            env, booking.id, chatId, 'deleted', null, 'Expired automatically', booking, null
          );
        }
      } catch (error) {
        failures += 1;
        console.log(`Cleanup of booking ${booking.id} failed: ${error.stack || error}`);
      }
    }
    // Separate scopes: a board that cannot be edited used to skip the tab too,
    // leaving the new charges off it — and a stale settle button up — with
    // nothing queued to put them there. Each call queues its own retry.
    try {
      await updateBoard(env, chatId, now);
    } catch (error) {
      failures += 1;
      console.log(`Board refresh for chat ${chatId} failed: ${error.stack || error}`);
    }
    // Not only when this pass wrote a charge: a pass that wrote one and then
    // failed before counting it leaves the retry with nothing new to write,
    // and the pinned tab used to stay without those charges. Any court that
    // could have billed somebody redraws it; the edit is a no-op when nothing
    // changed.
    if (!charged && !expired.some((row) => row.chat_id === chatId && !row.free)) continue;
    try {
      await updateTab(env, chatId);
    } catch (error) {
      failures += 1;
      console.log(`Tab refresh for chat ${chatId} failed: ${error.stack || error}`);
    }
  }
  return failures;
}

// "in 5 days" is only true on the day it was written. Nothing else touches a
// board that nobody books or joins, so each one is redrawn once per local day.
// The stamp is written before the redraw so a throw cannot turn into an
// every-minute retry — but only the current hour is claimed, not the whole
// day: a redraw that dies at the midnight tick (a deploy evicting the
// isolate, a Telegram hiccup) used to leave the countdown wrong until the
// next midnight, and one transient failure is not worth a day of lying.
// Success trades the hour stamp for the day's, which ends the retrying.
//
// Under DATA_CHAT_ID one updateBoard redraws every group's board, so the
// stale groups sharing one set of bookings are redrawn together, once. Called
// per group, as it used to be, N groups cost N² edits every midnight.
async function refreshStaleBoards(env, now) {
  let failures = 0;
  const stale = new Map();
  for (const chatId of allowedChats(env)) {
    try {
      const tz = await getTimezone(env, chatId);
      const parts = localParts(now, tz);
      const today = `${parts.y}-${parts.mo}-${parts.d}`;
      const attempt = `${today}~${parts.h}`;
      const setting = await env.DB.prepare(
        'SELECT board_message_id, board_day FROM settings WHERE chat_id = ?'
      ).bind(chatId).first();
      if (!setting || !setting.board_message_id) continue;
      if (setting.board_day === today || setting.board_day === attempt) continue;
      await env.DB.prepare('UPDATE settings SET board_day = ? WHERE chat_id = ?')
        .bind(attempt, chatId).run();
      const key = dataChatId(env, chatId);
      if (!stale.has(key)) stale.set(key, []);
      stale.get(key).push({ chatId, today });
    } catch (error) {
      failures += 1;
      console.log(`Daily board redraw for chat ${chatId} failed: ${error.stack || error}`);
    }
  }
  for (const group of stale.values()) {
    try {
      // The first stale group is the acting chat, whose failure is thrown;
      // a sibling's is queued for a retry by updateBoard itself.
      await updateBoard(env, group[0].chatId);
      for (const { chatId, today } of group) {
        await env.DB.prepare('UPDATE settings SET board_day = ? WHERE chat_id = ?')
          .bind(today, chatId).run();
      }
    } catch (error) {
      failures += 1;
      // One chat's dead board is its own problem; the others still redraw.
      console.log(`Daily board redraw for chat ${group[0].chatId} failed: ${error.stack || error}`);
    }
  }
  return failures;
}

// The board marks a court "playing now" once it starts, since its roster is
// locked from then on, but nothing redrew the board at that moment: a court
// in play kept offering its slots until it ended. The scheduler already wakes
// at every start, so the sweep after one redraws the boards it concerns. The
// window covers a tick that runs a little late; a repeat inside it changes
// nothing on the board.
const START_REDRAW_WINDOW_MS = 5 * 60 * 1000;

async function refreshStartedBoards(env, now) {
  const scope = chatScope(env, 'chat_id');
  const since = now - START_REDRAW_WINDOW_MS;
  const { results } = await env.DB.prepare(
    `SELECT chat_id, starts_at, ends_at FROM bookings
     WHERE starts_at <= ? AND starts_at > ? AND ends_at > ?${scope.sql}`
  ).bind(now, since, now, ...scope.args).all();
  // The rows are checked against the window and the allowlist again: a
  // redraw is a Telegram call per group, and it must never reach a chat the
  // sweep does not serve, whatever a looser database adapter hands back.
  const chats = maintenanceChats(env);
  const started = new Set(results
    .filter((row) => row.starts_at <= now && row.starts_at > since && row.ends_at > now
      && chats.includes(Number(row.chat_id)))
    .map((row) => Number(row.chat_id)));
  let failures = 0;
  for (const chatId of started) {
    try {
      await updateBoard(env, chatId, now);
    } catch (error) {
      failures += 1;
      console.log(`Board redraw at court start for chat ${chatId} failed: ${error.stack || error}`);
    }
  }
  return failures;
}

async function flushPendingRefreshes(env) {
  const chats = allowedChats(env);
  if (!chats.length) return 0;
  const { results } = await env.DB.prepare(
    `SELECT * FROM pending_refreshes
     WHERE chat_id IN (${chats.map(() => '?').join(', ')})
     ORDER BY updated_at LIMIT 50`
  ).bind(...chats).all();
  let failures = 0;
  for (const row of results) {
    const errors = [];
    // The board and the tab are separate messages; one failing is no reason
    // to leave the other stale.
    for (const [wanted, refresh] of [[row.board, updateBoard], [row.tab, updateTab]]) {
      if (!wanted) continue;
      try {
        await refresh(env, row.chat_id);
      } catch (error) {
        errors.push(error);
      }
    }
    try {
      if (!errors.length) {
        // Only the request that was read is done. One queued while this ran
        // bumped updated_at and stays for the next tick.
        await env.DB.prepare('DELETE FROM pending_refreshes WHERE chat_id = ? AND updated_at = ?')
          .bind(row.chat_id, row.updated_at).run();
        continue;
      }
      // A chat the bot has been removed from refuses every call for good, and
      // retrying it every minute kept maintenance from ever finishing cleanly —
      // which withheld the heartbeat and reported the whole bot as down. The
      // request is dropped; the next change queues it again, costing one call.
      if (errors.every((error) => CHAT_GONE.test(String(error.message || error)))) {
        await env.DB.prepare('DELETE FROM pending_refreshes WHERE chat_id = ?')
          .bind(row.chat_id).run();
        console.log(
          `Gave up refreshing chat ${row.chat_id}: the bot can no longer reach it `
          + `(${errors[0].message || errors[0]}). Remove it from ALLOWED_CHATS or add the bot back.`
        );
        continue;
      }
    } catch (error) {
      errors.push(error);
    }
    failures += 1;
    console.log(`Queued pinned refresh for chat ${row.chat_id} failed: ${errors.map((error) => error.stack || error).join('; ')}`);
  }
  return failures;
}

// Once a month, everyone owing more than the threshold is queued for their
// own itemised total. Nothing is sent from here: an ephemeral message fired
// from cron only reliably reaches somebody who is online at that instant
// (Bot API: "not guaranteed ... especially if they are offline"), and the
// people who most need the ask are exactly the ones who are not. Each queued
// row is delivered instead the next time that person posts or taps anything
// in the group — see deliverSightedTabNotice — when they are demonstrably
// there. Somebody not seen by the fallback day is sent it blind after all —
// see sendOverdueTabNotices — since a notice that might land beats one that
// never goes. The bot doing the asking is still the point: nobody has to be
// the naggy one. One row per debtor per month, so the ask repeats monthly and
// never more often; small balances are left to the pinned tab.
async function queueMonthlyTabNotices(env, now) {
  const chats = allowedChats(env);
  if (!chats.length) return 0;
  // One pass per set of books: the single shared ledger under DATA_CHAT_ID, or
  // each chat's own when nothing is shared. The old shape served only
  // chats[0], which silently skipped every other unshared chat's debtors.
  const dataChats = [...new Set(chats.map((chat) => dataChatId(env, chat)))];
  let failures = 0;
  for (const chatId of dataChats) {
    try {
      failures += Number(await queueMonthlyTabNoticesFor(env, now, chatId)) || 0;
    } catch (error) {
      failures += 1;
      console.log(`Monthly tab notices for chat ${chatId} failed: ${error.stack || error}`);
    }
  }
  return failures;
}

async function queueMonthlyTabNoticesFor(env, now, chatId) {
  const tz = await getTimezone(env, chatId);
  const parts = localParts(now, tz);
  if (parts.h < 9) return 0;
  const month = `${parts.y}-${parts.mo}`;
  const setting = await env.DB.prepare(
    'SELECT nudged_month FROM settings WHERE chat_id = ?'
  ).bind(chatId).first();
  if (setting && setting.nudged_month === month) return 0;
  const threshold = tabNoticeThresholdCents(env);
  for (const entry of await tabBalances(env, chatId)) {
    if (entry.balance < threshold) continue;
    // A debtor with no numeric id yet is queued too: the row is matched by
    // slug when they first post, which is also the moment they gain an id.
    await env.DB.prepare(
      `INSERT OR IGNORE INTO monthly_notice_deliveries
        (chat_id, month, slug, status, last_attempt_at, delivered_at, last_error)
       VALUES (?, ?, ?, 'pending', ?, NULL, NULL)`
    ).bind(chatId, month, entry.slug, now).run();
  }
  // Stamped at once: what is left is the sighting's job, not cron's.
  await env.DB.prepare(
    `INSERT INTO settings (chat_id, nudged_month) VALUES (?, ?)
     ON CONFLICT(chat_id) DO UPDATE SET nudged_month = excluded.nudged_month`
  ).bind(chatId, month).run();
  return 0;
}

// A row stuck in "sending" — the worker died mid-send — is claimable again
// after this long, the same grace the cron path used.
const NOTICE_CLAIM_GRACE_MS = 5 * 60 * 1000;

// The ask arrives with its reasons: the same line-by-line story 🧾 My tab
// tells, minus the rate card, so paying needs no second tap to trust.
async function tabNoticeHtml(env, dataChat, slug, tz, now) {
  const monthName = dateFormatter('en-SG', {
    timeZone: tz, month: 'long', year: 'numeric',
  }).format(new Date(now));
  const { results: rows } = await env.DB.prepare(
    'SELECT * FROM ledger WHERE chat_id = ? AND slug = ? ORDER BY created_at, id'
  ).bind(dataChat, slug).all();
  return [
    `💰 <b>Your squash tab — ${escapeHtml(monthName)}</b>`,
    ...breakdownLines(env, rows, tz, { pricing: false }),
  ].join('\n');
}

// Cron's half of the bargain. From the fallback day of the month, a notice
// nobody has collected by posting is sent the old way: an ephemeral message
// aimed at the debtor, into the chat they were last seated from, delivered
// only if they happen to be online — but a maybe beats a never. Sending it
// closes the row, because Telegram reports success either way and a later
// sighting cannot tell a dropped copy from one that was read; a second copy
// would nag everyone who did read the first. A transient failure stays
// retryable, five minutes apart; a row that cannot be sent at all — no
// numeric id yet — is marked once and left to the sighting path.
const NOTICE_NO_ID = 'no numeric id yet';

async function sendOverdueTabNotices(env, now) {
  const chats = allowedChats(env);
  if (!chats.length || !tabNoticeFallbackDay(env)) return 0;
  const dataChats = [...new Set(chats.map((chat) => dataChatId(env, chat)))];
  let failures = 0;
  for (const chatId of dataChats) {
    try {
      failures += Number(await sendOverdueTabNoticesFor(
        env, now, chatId, chats.includes(chatId) ? chatId : chats[0]
      )) || 0;
    } catch (error) {
      failures += 1;
      console.log(`Overdue tab notices for chat ${chatId} failed: ${error.stack || error}`);
    }
  }
  return failures;
}

async function sendOverdueTabNoticesFor(env, now, chatId, fallbackChat) {
  const tz = await getTimezone(env, chatId);
  const parts = localParts(now, tz);
  if (parts.d < tabNoticeFallbackDay(env) || parts.h < 9) return 0;
  const month = `${parts.y}-${parts.mo}`;
  const claimable = `(status = 'sending' OR (status = 'pending'
       AND (last_error IS NULL OR last_error LIKE 'Telegram delivery%')))
     AND last_attempt_at <= ?`;
  const { results: waiting } = await env.DB.prepare(
    `SELECT slug FROM monthly_notice_deliveries
     WHERE chat_id = ? AND month = ? AND ${claimable} ORDER BY slug`
  ).bind(chatId, month, now - NOTICE_CLAIM_GRACE_MS).all();
  if (!waiting.length) return 0;
  const balances = await tabBalances(env, chatId);
  const threshold = tabNoticeThresholdCents(env);
  const deleteAfter = endOfLocalDay(now, tz);
  let failures = 0;
  for (const { slug } of waiting) {
    const claim = await env.DB.prepare(
      `UPDATE monthly_notice_deliveries
       SET status = 'sending', last_attempt_at = ?, last_error = NULL
       WHERE chat_id = ? AND month = ? AND slug = ? AND ${claimable}`
    ).bind(now, chatId, month, slug, now - NOTICE_CLAIM_GRACE_MS).run();
    if (!claim.meta.changes) continue;
    const settle = (status, error = null) => env.DB.prepare(
      `UPDATE monthly_notice_deliveries
       SET status = ?, delivered_at = ?, last_error = ?
       WHERE chat_id = ? AND month = ? AND slug = ?`
    ).bind(status, status === 'delivered' && !error ? now : null, error,
      chatId, month, slug).run();
    const entry = balances.find((row) => row.slug === slug);
    if (!entry || entry.balance < threshold) {
      await settle('delivered', 'settled or under the threshold before delivery');
      continue;
    }
    if (!entry.user_id) {
      await settle('pending', NOTICE_NO_ID);
      continue;
    }
    // An ephemeral message is only visible in the chat it is posted to, and
    // the data chat id may be no chat at all: aim for the chat this player
    // was last seated from, falling back to one the bot serves.
    const seat = await env.DB.prepare(
      'SELECT chat_id FROM booking_players WHERE user_id = ? ORDER BY id DESC LIMIT 1'
    ).bind(entry.user_id).first();
    const target = reachableChat(env, { chat_id: seat && seat.chat_id }, fallbackChat);
    const html = await tabNoticeHtml(env, chatId, slug, tz, now);
    const outcome = await sendPrivately(env, target, html, entry.user_id, deleteAfter,
      { replyMarkup: OK_MARKUP });
    // A month whose notice Telegram kept refusing waits for the person's next
    // post. This one covers the same balance, so once it may have landed that
    // older month would be a second ask.
    const supersedeOtherMonths = () => env.DB.prepare(
      `UPDATE monthly_notice_deliveries SET status = 'delivered', last_error = ?
       WHERE chat_id = ? AND slug = ? AND month != ? AND status IN ('pending', 'sending')`
    ).bind('superseded by a later notice', chatId, slug, month).run();
    if (outcome === 'private' || outcome === 'refused') {
      await settle(outcome === 'private' ? 'delivered' : 'refused');
      if (outcome === 'private') await supersedeOtherMonths();
      continue;
    }
    // Sent blind closes the row whatever happened, and a timed-out copy may
    // have landed: asking again would nag whoever did read it.
    if (outcome === 'uncertain') {
      await settle('delivered', 'Telegram timed out; may have arrived');
      await supersedeOtherMonths();
      continue;
    }
    failures += 1;
    await settle('pending', `Telegram delivery ${outcome}`);
  }
  return failures;
}

// Somebody just posted or tapped in the group: if a tab notice is waiting for
// them, this is the moment it can actually land. Called after every update,
// so the common case — nothing waiting — has to be one indexed read and out.
//
// Matching is by ledger slug: u<id> for an account the ledger knows by id,
// @handle for one it only knows provisionally. Both spellings are tried, since
// which one the ledger uses depends on when the person first posted. A handle
// can change hands, so a row whose balance is tied to some other id is left
// alone rather than handed to the current holder. The amount is read fresh at
// delivery: a balance paid off since the queue was written is not asked for,
// and one that has dropped under the threshold is not either.
export async function deliverSightedTabNotice(env, chatId, from, now = Date.now()) {
  if (!from || !from.id) return;
  const dataChat = dataChatId(env, chatId);
  const slugs = [...new Set([`u${from.id}`, identity(from).slug])];
  const due = await env.DB.prepare(
    `SELECT month, slug FROM monthly_notice_deliveries
     WHERE chat_id = ? AND slug IN (?, ?)
       AND (status = 'pending' OR (status = 'sending' AND last_attempt_at <= ?))
     ORDER BY month DESC LIMIT 1`
  ).bind(dataChat, slugs[0], slugs[1] || slugs[0], now - NOTICE_CLAIM_GRACE_MS).first();
  if (!due) return;
  const claim = await env.DB.prepare(
    `UPDATE monthly_notice_deliveries
     SET status = 'sending', last_attempt_at = ?, last_error = NULL
     WHERE chat_id = ? AND month = ? AND slug = ?
       AND (status = 'pending' OR (status = 'sending' AND last_attempt_at <= ?))`
  ).bind(now, dataChat, due.month, due.slug, now - NOTICE_CLAIM_GRACE_MS).run();
  if (!claim.meta.changes) return;
  const settle = (status, error = null) => env.DB.prepare(
    `UPDATE monthly_notice_deliveries
     SET status = ?, delivered_at = ?, last_error = ?
     WHERE chat_id = ? AND month = ? AND slug = ?`
  ).bind(status, status === 'delivered' && !error ? now : null, error,
    dataChat, due.month, due.slug).run();
  const balances = await tabBalances(env, chatId);
  // Somebody the tab knew only by @handle has the handle's charges moved to
  // their account id by their first post (ledger_alias_claim), before this
  // runs, so a notice queued under the handle finds its balance under the id.
  const entry = balances.find((row) => row.slug === due.slug)
    || (due.slug !== slugs[0] ? balances.find((row) => row.slug === slugs[0]) : undefined);
  if (entry && entry.user_id && Number(entry.user_id) !== Number(from.id)) {
    // The handle now belongs to somebody else; the balance does not.
    await settle('pending');
    return;
  }
  if (!entry || entry.balance < tabNoticeThresholdCents(env)) {
    await settle('delivered', 'settled or under the threshold before delivery');
    return;
  }
  const tz = await getTimezone(env, chatId);
  const html = await tabNoticeHtml(env, dataChat, entry.slug, tz, now);
  // Sent to the chat the person is in right now — the one place an ephemeral
  // message is certain to be looked at — and cleared with the day's receipts.
  const outcome = await sendPrivately(env, chatId, html, from.id, endOfLocalDay(now, tz),
    { replyMarkup: OK_MARKUP });
  if (outcome === 'private' || outcome === 'refused' || outcome === 'uncertain') {
    // A timed-out copy may have landed, and a second ask for one balance is
    // the thing this notice must never be.
    await settle(outcome === 'refused' ? 'refused' : 'delivered',
      outcome === 'uncertain' ? 'Telegram timed out; may have arrived' : null);
    // Older months still queued for the same person, or this month under
    // their other spelling, would be a second ask on their next post, for a
    // balance this notice already covers.
    await env.DB.prepare(
      `UPDATE monthly_notice_deliveries SET status = 'delivered', last_error = ?
       WHERE chat_id = ? AND slug IN (?, ?) AND status IN ('pending', 'sending')
         AND (month < ? OR (month = ? AND slug != ?))`
    ).bind('superseded by a later notice', dataChat, slugs[0], slugs[1] || slugs[0],
      due.month, due.month, due.slug).run();
    return;
  }
  await settle('pending', `Telegram delivery ${outcome}`);
}

export async function runMaintenance(env, now = Date.now()) {
  const stages = [
    ['availability announcements', () => maintainAnnouncements(env, now)],
    // Day reminders before 2-hour ones: each court's newest reminder deletes
    // the one before, so a tick that finds both due (after an outage, say)
    // must leave the 2-hour one standing, not the day's.
    ['day reminders', () => sendDueReminders(env, now)],
    ['two-hour reminders', () => sendPreReminders(env, now)],
    ['reminder roster retries', () => retryReminderEdits(env, now)],
    ['private roster notices', () => retryPrivateNotices(env, now)],
    ['queued pinned refreshes', () => flushPendingRefreshes(env)],
    ['board refresh', () => refreshStaleBoards(env, now)],
    ['court start redraw', () => refreshStartedBoards(env, now)],
    ['monthly tab notices', () => queueMonthlyTabNotices(env, now)],
    ['overdue tab notices', () => sendOverdueTabNotices(env, now)],
    ['message cleanup', () => purgeFinishedMessages(env, now)],
    ['booking cleanup', () => removeExpiredBookings(env, now)],
  ];
  const failures = [];
  for (const [name, run] of stages) {
    try {
      const count = Number(await run()) || 0;
      if (count) failures.push(`${name}: ${count} failed item${count === 1 ? '' : 's'}`);
    } catch (error) {
      failures.push(`${name}: ${error.message || error}`);
      console.log(`${name} maintenance failed: ${error.stack || error}`);
    }
  }
  return { ok: failures.length === 0, failures };
}

export function isSameLocalDay(a, b, tz) {
  const x = localParts(a, tz);
  const y = localParts(b, tz);
  return x.y === y.y && x.mo === y.mo && x.d === y.d;
}
