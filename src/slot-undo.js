import { allowedChats, dataChatId } from './scope.js';
import { actorRevisionStatement } from './private-notices.js';

// Delivery flags deliberately do not participate: the maintenance cron can
// remind a player without changing the seat their Undo refers to.
const seatObject = `json_object('id', p.id, 'chat_id', p.chat_id, 'user_id', p.user_id,
  'slug', p.slug, 'name', p.name, 'added_by_user_id', p.added_by_user_id,
  'heads', p.heads, 'created_at', p.created_at)`;
const snapshot = (booking, user, slug) => `(SELECT json_group_array(${seatObject}) FROM
  (SELECT * FROM booking_players WHERE booking_id = ${booking}
   AND (user_id = ${user} OR (user_id IS NULL AND slug = ${slug})) ORDER BY id) p)`;
const headsIn = (state) => `(SELECT COALESCE(SUM(json_extract(value, '$.heads')), 0)
  FROM json_each(${state}))`;

function newToken() {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)),
    (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// The proof and roster write commit together. Never replay a mutation after
// an ambiguous D1 failure. A later actor change fences off stale recovery.
function moveProof(env, operation, token, reversing) {
  const joined = reversing ? 'leave' : 'join';
  return env.DB.prepare(`INSERT INTO slot_move_proofs
    (operation,booking_id,chat_id,user_id,revision,generation,status,heads,undo_token)
    SELECT ?, u.booking_id,u.chat_id,u.user_id,v.revision,b.reminder_generation,
      CASE WHEN u.action = ? THEN 'joined' ELSE 'left' END,
      ${headsIn("CASE WHEN u.action = 'join' THEN u.after_state ELSE u.before_state END")}, ?
    FROM slot_undos u JOIN bookings b ON b.id = u.booking_id
    JOIN private_notice_actor_versions v ON v.booking_id = u.booking_id AND v.actor_key = 'u' || u.user_id
    WHERE u.token = ? AND u.active = ?`)
    .bind(operation, joined, reversing ? null : token, token, reversing ? 2 : 1);
}

async function readMove(env, { operation, chatId, from }) {
  const row = await env.DB.prepare(`SELECT b.*, p.status AS move_status, p.heads AS move_heads,
      p.revision AS move_revision, p.undo_token AS move_undo
    FROM slot_move_proofs p JOIN bookings b ON b.id = p.booking_id
    JOIN private_notice_actor_versions v ON v.booking_id = b.id AND v.actor_key = 'u' || p.user_id
    WHERE p.operation = ? AND p.chat_id = ? AND p.user_id = ? AND b.chat_id = ?
      AND p.generation = b.reminder_generation AND p.revision = v.revision AND b.starts_at > ?
      AND (p.undo_token IS NULL OR EXISTS
        (SELECT 1 FROM slot_undos WHERE token = p.undo_token AND active = 1))`)
    .bind(operation, chatId, from.id, dataChatId(env, chatId), Date.now()).first();
  if (!row) return null;
  const { move_status: status, move_heads: heads, move_revision: actorRevision, move_undo, ...booking } = row;
  return { booking, status, heads, actorRevision, undo: move_undo || undefined };
}

async function reconcileMove(env, operation, chatId, from, error) {
  const job = { type: 'slot-receipt', operation, chatId,
    from: { id: from.id, username: from.username || null, first_name: from.first_name || null } };
  let result;
  try { result = await readMove(env, job); }
  catch {
    if (env.REMINDER_RECOVERY?.send) await env.REMINDER_RECOVERY.send(job);
  }
  if (!result) throw error;
  return result;
}

export async function recoverSlotReceipt(env, job, notify, refresh, board) {
  if (!allowedChats(env).includes(job.chatId) || !Number.isSafeInteger(job.from?.id)
      || !/^[a-f0-9]{24}$/.test(job.operation)) return;
  const move = await readMove(env, job);
  if (!move) return;
  await Promise.all([
    notify(env, job.chatId, move.booking, job.from, move.status, move.heads, {
      undo: move.undo, actorRevision: move.actorRevision, burstId: job.operation, recovery: true,
    }),
    refresh(env, move.booking.id), board(env, job.chatId),
  ]);
}

// All statements share D1's transaction: capture the old seat before deleting
// it, and only retain a receipt if the guarded roster mutation actually won.
export async function captureSlotMove(env, { chatId, bookingId, who, now, read, mutation, existing }) {
  const token = newToken();
  const dataChat = dataChatId(env, chatId);
  const before = snapshot('?', '?', '?');
  const capture = env.DB.prepare(`INSERT INTO slot_undos
    (token, booking_id, chat_id, user_id, actor_slug, action, before_state, created_at, expires_at)
    SELECT ?, ?, ?, ?, ?, ?, ${before}, ?, starts_at FROM bookings
    WHERE id = ? AND chat_id = ? AND starts_at > ? AND ends_at > ? AND ? > 0`)
    .bind(token, bookingId, chatId, who.userId || 0, who.slug, mutation.action,
      bookingId, who.userId || 0, who.slug, now, bookingId, dataChat, now, now, who.userId || 0);
  const after = snapshot('u.booking_id', 'u.user_id', 'u.actor_slug');
  const activate = env.DB.prepare(`UPDATE slot_undos AS u SET active = 1, after_state = ${after}
    WHERE token = ? AND changes() > 0`).bind(token);
  const operation = newToken();
  const results = await env.DB.batch([
    read, capture, mutation.statement, activate,
    // Removing a provisional seat only fires the slug trigger. Also advance
    // the verified actor's version so a lost Leave can be recovered by id.
    env.DB.prepare(`INSERT INTO private_notice_actor_versions (booking_id, actor_key, revision)
      SELECT booking_id, 'u' || user_id, 1 FROM slot_undos u
      WHERE token = ? AND active = 1 AND action = 'leave' AND NOT EXISTS (
        SELECT 1 FROM json_each(u.before_state) WHERE json_extract(value, '$.user_id') = u.user_id)
      ON CONFLICT (booking_id, actor_key) DO UPDATE SET revision = revision + 1`).bind(token),
    env.DB.prepare('DELETE FROM slot_undos WHERE token = ? AND active = 0').bind(token),
    existing || env.DB.prepare('SELECT 1 WHERE 0').bind(),
    env.DB.prepare('SELECT token, action, before_state, after_state FROM slot_undos WHERE token = ? AND active = 1').bind(token),
    actorRevisionStatement(env, bookingId, who.userId, who.slug),
    moveProof(env, operation, token, false),
  ]).catch(async error => ({ recovered: await reconcileMove(env, operation, chatId,
    { id: who.userId, username: who.username, first_name: who.name }, error) }));
  if (results.recovered) return results;
  const receipt = results[7].results?.[0];
  return {
    read: results[0], changed: results[2], existing: results[6],
    undo: receipt ? token : undefined,
    actorRevision: results[8].results?.[0]?.revision,
    heads: receipt ? JSON.parse(receipt.action === 'join' ? receipt.after_state : receipt.before_state)
      .reduce((sum, player) => sum + player.heads, 0) : undefined,
  };
}

// A claimed receipt is removed by the roster trigger in this same batch.
// Failed guards leave it untouched, so a full-court refusal can be retried
// after room opens. Actor/chat/booking guards apply to every statement.
export async function undoOwnSlot(env, chatId, token, from, expectedBookingId = null) {
  if (!/^[a-f0-9]{24}$/.test(String(token)) || !Number.isSafeInteger(from?.id)
    || typeof env.DB.batch !== 'function') return { status: 'undo-expired' };
  const now = Date.now();
  const scope = `u.token = ? AND u.chat_id = ? AND u.user_id = ?
    AND (? IS NULL OR u.booking_id = ?)`;
  const args = [token, chatId, from.id, expectedBookingId, expectedBookingId];
  const current = snapshot('u.booking_id', 'u.user_id', 'u.actor_slug');
  const canUndo = `${scope} AND u.active = 1 AND u.expires_at > ?
    AND EXISTS (SELECT 1 FROM bookings b WHERE b.id = u.booking_id AND b.chat_id = ?
      AND b.starts_at > ? AND b.ends_at > ?)
    AND ${current} = u.after_state`;
  const liveArgs = [...args, now, dataChatId(env, chatId), now, now];
  const claim = env.DB.prepare(`UPDATE slot_undos AS u SET active = 2 WHERE ${canUndo}
    AND (u.action = 'join' OR (
      (SELECT COALESCE(SUM(heads), 0) FROM booking_players WHERE booking_id = u.booking_id)
        + ${headsIn('u.before_state')} <=
        (SELECT COALESCE(capacity, 3) FROM bookings WHERE id = u.booking_id)
      AND NOT EXISTS (SELECT 1 FROM booking_players p JOIN json_each(u.before_state) j
        ON p.id = json_extract(j.value, '$.id')
          OR (p.booking_id = u.booking_id AND p.slug = json_extract(j.value, '$.slug')))
    ))`).bind(...liveArgs);
  const claimed = `${scope} AND u.active = 2`;
  const operation = newToken();
  const rows = await env.DB.batch([
    env.DB.prepare(`SELECT u.*, b.starts_at, b.ends_at FROM slot_undos u
      LEFT JOIN bookings b ON b.id = u.booking_id WHERE ${scope}`).bind(...args),
    env.DB.prepare(`SELECT b.* FROM bookings b JOIN slot_undos u ON u.booking_id = b.id
      WHERE ${scope} AND b.chat_id = ?`).bind(...args, dataChatId(env, chatId)),
    claim,
    // Delete just the exact joined rows. The state guard above prevents an
    // old receipt from removing a newer join or an admin's amended seat.
    env.DB.prepare(`DELETE FROM booking_players WHERE id IN (
      SELECT json_extract(j.value, '$.id') FROM slot_undos u, json_each(u.after_state) j
      WHERE ${claimed} AND u.action = 'join')`).bind(...args),
    env.DB.prepare(`INSERT INTO booking_players
      (id, booking_id, chat_id, user_id, slug, name, added_by_user_id, heads,
       reminder_sent, pre_reminder_sent, created_at)
      SELECT json_extract(j.value, '$.id'), u.booking_id, json_extract(j.value, '$.chat_id'),
        COALESCE(json_extract(j.value, '$.user_id'), u.user_id), json_extract(j.value, '$.slug'),
        json_extract(j.value, '$.name'), json_extract(j.value, '$.added_by_user_id'),
        json_extract(j.value, '$.heads'), b.reminder_sent, b.pre_reminder_sent,
        json_extract(j.value, '$.created_at')
      FROM slot_undos u JOIN bookings b ON b.id = u.booking_id, json_each(u.before_state) j
      WHERE ${claimed} AND u.action = 'leave'`).bind(...args),
    env.DB.prepare(`SELECT v.revision FROM private_notice_actor_versions v JOIN slot_undos u
      ON u.booking_id = v.booking_id AND v.actor_key = 'u' || u.user_id WHERE ${claimed}`).bind(...args),
    moveProof(env, operation, token, true),
    env.DB.prepare(`DELETE FROM slot_undos AS u WHERE ${claimed}`).bind(...args),
  ]).catch(error => reconcileMove(env, operation, chatId, from, error));
  if (!Array.isArray(rows)) return rows;
  const record = rows[0].results[0], booking = rows[1].results[0];
  if (!record) return { status: 'undo-expired' };
  if (!booking || booking.ends_at <= now) return { status: 'gone', booking };
  if (booking.starts_at <= now) return { status: 'started', booking };
  if (rows[3].meta.changes || rows[4].meta.changes) return {
    status: record.action === 'join' ? 'left' : 'joined', booking,
    actorRevision: rows[5].results[0]?.revision,
    heads: JSON.parse(record.action === 'join' ? record.after_state : record.before_state)
      .reduce((sum, player) => sum + player.heads, 0),
  };
  // A valid Leave receipt can be blocked by another player's new seat.
  return { status: record.action === 'leave' && record.active === 1
    && record.expires_at > now ? 'full' : 'undo-expired', booking };
}
