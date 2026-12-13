import { allowedChats, dataChatId, sharingData } from './scope.js';
import { removePublicCopy, sendMessage } from './telegram.js';

const MINUTE = 60000;
const PERMANENT = /blocked|not found|not a member|not_participant|forbidden|deactivated/i;
const token = () => Array.from(crypto.getRandomValues(new Uint8Array(12)),
  (byte) => byte.toString(16).padStart(2, '0')).join('');
const bookingKey = `b.court || '|' || b.starts_at || '|' || b.ends_at || '|' || b.reminder_generation`;
export const privateNoticeActorKey = (actorId, slug = '') => actorId ? `u${actorId}` : `s${slug}`;
const actorVersion = (booking, key) => `COALESCE((SELECT revision FROM private_notice_actor_versions
  WHERE booking_id = ${booking} AND actor_key = ${key}), 0)`;

export function actorRevisionStatement(env, bookingId, actorId, slug) {
  return env.DB.prepare(`SELECT ${actorVersion('?', '?')} AS revision`)
    .bind(bookingId, privateNoticeActorKey(actorId, slug));
}

export async function currentPanelMove(env, chatId, booking, actor, revision, expiresAt, undo) {
  const row = await env.DB.prepare(`SELECT 1 FROM bookings b WHERE b.id = ? AND b.chat_id = ?
    AND b.court = ? AND b.starts_at = ? AND b.ends_at = ? AND b.reminder_generation = ?
    AND ${actorVersion('b.id', '?')} = ?
    AND (? IS NULL OR EXISTS (SELECT 1 FROM slot_undos u WHERE u.token = ?
      AND u.active = 1 AND u.booking_id = b.id AND u.chat_id = ? AND u.user_id = ?))`)
    .bind(booking.id, dataChatId(env, chatId), booking.court, booking.starts_at, booking.ends_at,
      booking.reminder_generation || 0, privateNoticeActorKey(actor.userId, actor.slug), revision,
      undo, undo, chatId, actor.userId).first();
  return Boolean(row) && Date.now() < expiresAt;
}

export async function captureActorMutation(env, statement, bookingId, actorId, slug) {
  if (typeof env.DB.batch !== 'function') return { changed: await statement.run() };
  const [changed, version] = await env.DB.batch([
    statement, actorRevisionStatement(env, bookingId, actorId, slug),
  ]);
  return { changed, actorRevision: version.results?.[0]?.revision };
}

export function rosterNoticeId(burstId, userId) {
  return (BigInt(`0x${burstId}`) ^ BigInt(userId)).toString(16).padStart(24, '0');
}

export async function recoverRosterNoticeBurst(env, intent) {
  return recover(env, { type: 'private-notice-burst', intent });
}

async function recover(env, body) {
  if (!env.REMINDER_RECOVERY?.send) return false;
  try { await env.REMINDER_RECOVERY.send(body); return true; }
  catch (error) { console.log(`Private notice recovery queue failed: ${error.stack || error}`); return false; }
}

// An HTTP response explicitly rejecting a request proves non-delivery. A
// network error or timeout does not, even when it lacks an AbortError name.
async function deliver(env, event, callbackQueryId = null, { validateUndo = true, cleanups } = {}) {
  let replyMarkup = event.replyMarkup;
  if (event.undoToken && validateUndo) {
    const valid = await env.DB.prepare(`SELECT token FROM slot_undos
      WHERE token = ? AND chat_id = ? AND user_id = ? AND active = 1 AND expires_at > ?`)
      .bind(event.undoToken, event.chatId, event.userId, Date.now()).first();
    if (!valid && replyMarkup) replyMarkup = { ...replyMarkup,
      inline_keyboard: replyMarkup.inline_keyboard.map((row) => row.filter((button) =>
        !String(button.callback_data || '').startsWith('sb:undo:'))).filter((row) => row.length) };
  }
  const sent = await sendMessage(env, event.chatId, event.html, {
    receiverUserId: event.userId, callbackQueryId, replyMarkup,
  });
  if (!sent.ok) {
    if (sent.timedOut || !Number.isInteger(sent.error_code)) return 'uncertain';
    if (PERMANENT.test(String(sent.description || ''))) return 'refused';
    return sent.error_code === 429 || sent.error_code >= 500 ? 'failed' : 'refused';
  }
  if (sent.result?.ephemeral_message_id) {
    try {
      const statement = env.DB.prepare(`INSERT INTO sent_messages
        (chat_id, receiver_user_id, message_id, is_ephemeral, delete_after, created_at)
        VALUES (?, ?, ?, 1, ?, ?)`).bind(event.chatId, event.userId,
        sent.result.ephemeral_message_id, event.deleteAfter, Date.now());
      if (cleanups) cleanups.push(statement);
      else await statement.run();
    } catch (error) { console.log(`Message cleanup record failed: ${error.stack || error}`); }
    return 'private';
  }
  if (sent.result?.message_id) await removePublicCopy(env, event.chatId, sent.result.message_id);
  return 'not-ephemeral';
}

async function insertEvent(env, event) {
  return env.DB.prepare(`INSERT OR IGNORE INTO private_notice_retries
    (id, booking_id, chat_id, user_id, actor_id, actor_key, actor_revision, allow_absent, booking_key, payload,
     next_attempt_at, expires_at, created_at)
    SELECT ?, b.id, ?, ?, ?, ?, ?, ?, ${bookingKey}, ?, ?, ?, ? FROM bookings b
    WHERE b.id = ? AND b.chat_id = ? AND b.ends_at > ? AND ? > ?
      AND (? IS NULL OR ${bookingKey} = ?)
      AND ${actorVersion('b.id', '?')} = ?`)
    .bind(event.id, event.chatId, event.userId, event.actorId, event.actorKey, event.actorRevision, event.allowAbsent ? 1 : 0,
      JSON.stringify(event), event.createdAt, event.expiresAt, event.createdAt,
      event.bookingId, dataChatId(env, event.chatId), Date.now(), event.expiresAt, Date.now(),
      event.bookingKey || null, event.bookingKey || null, event.actorKey, event.actorRevision).run();
}

async function release(env, id, claimToken, retryAt, recoverOnFailure = true) {
  try {
    await env.DB.prepare(`UPDATE private_notice_retries SET state = 'pending',
      next_attempt_at = ?, lease_until = 0, outcome = NULL
      WHERE id = ? AND claim_token = ?
        AND (state = 'sending' OR (state = 'done' AND outcome = 'uncertain'))`)
      .bind(retryAt, id, claimToken).run();
    return true;
  } catch (error) {
    if (!recoverOnFailure) throw error;
    console.log(`Private notice known-failure release failed: ${error.stack || error}`);
    return recover(env, { type: 'private-notice-release', id, claimToken, retryAt });
  }
}

async function attempt(env, id, now, callbackQueryId = null, deliveryOptions = {}) {
  const chats = allowedChats(env);
  if (!chats.length) return 'refused';
  const claimToken = token();
  let row;
  try {
    row = await env.DB.prepare(`UPDATE private_notice_retries AS n SET state = 'sending',
      claim_token = ?, lease_until = ?, attempts = attempts + 1
      WHERE id = ? AND state = 'pending' AND next_attempt_at <= ? AND expires_at > ?
        AND chat_id IN (${chats.map(() => '?').join(',')})
        AND ${actorVersion('n.booking_id', 'n.actor_key')} = n.actor_revision
        AND EXISTS (SELECT 1 FROM bookings b WHERE b.id = n.booking_id
          AND b.chat_id = COALESCE(?, n.chat_id) AND ${bookingKey} = n.booking_key AND b.ends_at > ?)
        AND ((allow_absent = 1 AND user_id = actor_id) OR EXISTS
          (SELECT 1 FROM booking_players p WHERE p.booking_id = n.booking_id AND p.user_id = n.user_id))
      RETURNING *`).bind(claimToken, now + MINUTE, id, now, now,
        ...chats, sharingData(env), now).first();
  } catch (error) {
    // No send was attempted by this claim, so a fenced release is safe even
    // if D1 committed its UPDATE before losing the response.
    await release(env, id, claimToken, now + MINUTE);
    return 'failed';
  }
  if (!row) return 'queued';
  const event = JSON.parse(row.payload);
  if (deliveryOptions.immediateHtml && row.attempts === 1) event.html = deliveryOptions.immediateHtml;
  let outcome;
  try { outcome = await deliver(env, event, callbackQueryId, deliveryOptions); }
  catch (error) {
    // A DB read before send (Undo validation) is known not to have delivered.
    await release(env, id, claimToken, now + MINUTE);
    return 'failed';
  }
  if (outcome === 'failed') {
    await release(env, id, claimToken, now + Math.min(15 * MINUTE, MINUTE * 2 ** (row.attempts - 1)));
  } else {
    try {
      await env.DB.prepare(`UPDATE private_notice_retries SET state = 'done', outcome = ?, lease_until = 0
        WHERE id = ? AND claim_token = ? AND state = 'sending'`)
        .bind(outcome, id, claimToken).run();
    } catch (error) {
      // A sent/ambiguous claim is never released. Its lease becomes a terminal
      // uncertain tombstone, retaining deduplication for queue redelivery.
      console.log(`Private notice completion not recorded: ${error.stack || error}`);
    }
  }
  return outcome;
}

export async function queuePrivateNotice(env, options) {
  const { cleanups, immediateHtml, recovery = false, ...payload } = options;
  const event = { ...payload, id: options.id || token(), createdAt: Date.now() };
  // Lightweight test doubles do not implement D1 transactions. Production D1
  // always does; retain the existing immediate-send contract for those mocks.
  if (typeof env.DB.batch !== 'function') return deliver(env, { ...event, html: immediateHtml || event.html }, options.callbackQueryId,
    { validateUndo: false, cleanups });
  if (!allowedChats(env).includes(event.chatId) || !Number.isSafeInteger(event.userId) || event.userId <= 0
    || !Number.isSafeInteger(event.actorId) || event.allowAbsent && event.userId !== event.actorId) return 'refused';
  try {
    event.actorKey ||= privateNoticeActorKey(event.actorId, event.actorSlug);
    event.actorRevision ??= (await actorRevisionStatement(env, event.bookingId, event.actorId, event.actorSlug).first())?.revision ?? 0;
    await insertEvent(env, event);
  }
  catch (error) {
    if (recovery) throw error;
    console.log(`Private notice enqueue failed: ${error.stack || error}`);
    return await recover(env, { type: 'private-notice-create', event }) ? 'queued' : 'failed';
  }
  return attempt(env, event.id, Date.now(), options.callbackQueryId,
    { validateUndo: recovery, cleanups, immediateHtml: recovery ? null : immediateHtml });
}

export async function retryPrivateNotices(env, now = Date.now()) {
  const chats = allowedChats(env);
  if (!chats.length) return 0;
  // A dead worker may have sent its request. Expiring its lease must never
  // re-open that claim; an independent known-failure release can still do so.
  await env.DB.prepare(`UPDATE private_notice_retries SET state = 'done', outcome = 'uncertain', lease_until = 0
    WHERE state = 'sending' AND lease_until <= ? AND chat_id IN (${chats.map(() => '?').join(',')})`)
    .bind(now, ...chats).run();
  await env.DB.prepare(`DELETE FROM private_notice_retries WHERE expires_at <= ?
    AND chat_id IN (${chats.map(() => '?').join(',')})`).bind(now, ...chats).run();
  await env.DB.prepare(`UPDATE private_notice_retries AS n SET state = 'done', outcome = 'obsolete'
    WHERE state = 'pending' AND chat_id IN (${chats.map(() => '?').join(',')}) AND (
      ${actorVersion('n.booking_id', 'n.actor_key')} <> n.actor_revision OR
      NOT EXISTS (SELECT 1 FROM bookings b WHERE b.id = n.booking_id
        AND b.chat_id = COALESCE(?, n.chat_id) AND ${bookingKey} = n.booking_key AND b.ends_at > ?)
      OR (NOT (allow_absent = 1 AND user_id = actor_id) AND NOT EXISTS
        (SELECT 1 FROM booking_players p WHERE p.booking_id = n.booking_id AND p.user_id = n.user_id)))`)
    .bind(...chats, sharingData(env), now).run();
  const { results } = await env.DB.prepare(`SELECT id FROM private_notice_retries
    WHERE state = 'pending' AND next_attempt_at <= ? AND expires_at > ?
      AND chat_id IN (${chats.map(() => '?').join(',')}) ORDER BY next_attempt_at LIMIT 50`)
    .bind(now, now, ...chats).all();
  let failures = 0;
  for (const row of results) if (await attempt(env, row.id, now) === 'failed') failures += 1;
  return failures;
}

export async function nextPrivateNoticeDue(env) {
  const chats = allowedChats(env);
  if (!chats.length) return null;
  const row = await env.DB.prepare(`SELECT MIN(CASE WHEN state = 'pending' THEN MIN(next_attempt_at, expires_at)
    WHEN state = 'sending' THEN MIN(lease_until, expires_at) ELSE expires_at END) AS due
    FROM private_notice_retries WHERE chat_id IN (${chats.map(() => '?').join(',')})`)
    .bind(...chats).first();
  return row?.due ?? null;
}

export async function consumePrivateNoticeRecovery(env, body, notifyRoster) {
  if (body?.type === 'private-notice-burst') {
    const intent = body.intent;
    if (!intent || !/^[a-f0-9]{24}$/.test(intent.burstId) || !allowedChats(env).includes(intent.chatId)
      || !Number.isSafeInteger(intent.actorRevision) || !intent.booking || typeof notifyRoster !== 'function') return;
    const booking = await env.DB.prepare(`SELECT b.* FROM bookings b
      WHERE b.id = ? AND b.chat_id = ? AND ${bookingKey} = ? AND b.ends_at > ?
        AND ${actorVersion('b.id', '?')} = ?`)
      .bind(intent.booking.id, dataChatId(env, intent.chatId), intent.bookingKey, Date.now(),
        privateNoticeActorKey(intent.from?.id, intent.actorSlug), intent.actorRevision).first();
    if (!booking || intent.expiresAt <= Date.now()) return;
    await notifyRoster(env, intent.chatId, booking, intent.from, intent.action, intent.heads,
      { tellActor: intent.tellActor, undo: intent.undo, burstId: intent.burstId,
        actorRevision: intent.actorRevision, recovery: true });
    return;
  }
  if (body?.type === 'private-notice-release') {
    if (typeof body.id !== 'string' || typeof body.claimToken !== 'string'
      || !Number.isFinite(body.retryAt)) return;
    await release(env, body.id, body.claimToken, body.retryAt, false);
    return;
  }
  if (body?.type !== 'private-notice-create') return;
  const event = body.event;
  if (!event || !/^[a-f0-9]{24}$/.test(event.id) || !Number.isSafeInteger(event.userId) || event.userId <= 0
    || !Number.isSafeInteger(event.actorId) || !allowedChats(env).includes(event.chatId)
    || !Number.isSafeInteger(event.bookingId) || !Number.isFinite(event.expiresAt)
    || !Number.isFinite(event.createdAt) || !Number.isFinite(event.deleteAfter)
    || typeof event.html !== 'string' || event.allowAbsent && event.userId !== event.actorId
    || typeof event.actorKey !== 'string' || !Number.isSafeInteger(event.actorRevision)
    || event.expiresAt <= Date.now()) return;
  await insertEvent(env, event);
  await attempt(env, event.id, Date.now());
}
