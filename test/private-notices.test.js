import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { notifyRosterOfChange } from '../src/bookings.js';
import { recoverSlotReceipt } from '../src/slot-undo.js';
import { joinBooking, leaveBooking } from '../src/players.js';
import { settleSlotMove, flipPlusOne, seatPlayer } from '../src/actions.js';
import { consumePrivateNoticeRecovery, nextPrivateNoticeDue, queuePrivateNotice, retryPrivateNotices } from '../src/private-notices.js';
import { d1, schemaDb } from './d1.js';

const now = Date.UTC(2026, 11, 7, 2), MINUTE = 60000, HOUR = 3600000;
const actor = { id: 6, username: 'mel', first_name: 'Mel' };
let sql, env, sends, jobs, response;
const booking = () => sql.prepare('SELECT * FROM bookings WHERE id = 1').get();
const rows = () => sql.prepare('SELECT * FROM private_notice_retries ORDER BY created_at').all();
const notice = (extra = {}) => ({ chatId: -123, bookingId: 1, userId: 5, actorId: 6,
  html: 'Mel joined Court 4', replyMarkup: { inline_keyboard: [[{ text: 'OK', callback_data: 'sb:ok' }]] },
  deleteAfter: now + 4 * HOUR, expiresAt: now + 3 * HOUR,
  bookingKey: `4|${now + 3 * HOUR}|${now + 4 * HOUR}|0`, ...extra });
const tick = async (time = now + MINUTE) => { vi.setSystemTime(time); return retryPrivateNotices(env, time); };

beforeEach(() => {
  vi.useFakeTimers({ now, toFake: ['Date'] });
  sql = schemaDb();
  sql.exec(readFileSync(new URL('../migrations/026-private-notice-retries.sql', import.meta.url), 'utf8'));
  sql.prepare(`INSERT INTO bookings
    (id, chat_id, court, starts_at, ends_at, reminder_at, pre_reminder_at, capacity, created_at)
    VALUES (1, -123, '4', ?, ?, ?, ?, 4, ?)`).run(now + 3 * HOUR, now + 4 * HOUR, now - HOUR, now + HOUR, now);
  sql.prepare(`INSERT INTO booking_players (booking_id,chat_id,user_id,slug,name,created_at)
    VALUES (1,-123,5,'@bob','Bob',?)`).run(now);
  sends = []; jobs = []; response = { ok: true, result: { ephemeral_message_id: 88 } };
  env = { DB: d1(sql), BOT_TOKEN: 'test', ALLOWED_CHATS: '-123,-456',
    REMINDER_RECOVERY: { send: async (body) => { jobs.push(body); } } };
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    const method = String(url).split('/').at(-1), body = JSON.parse(init.body);
    if (method === 'sendMessage') {
      sends.push(body);
      if (response instanceof Error) throw response;
      return Response.json(response);
    }
    return Response.json({ ok: true, result: true });
  }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); sql.close(); });

// Inject failures before or after the real D1 statement, retaining real SQL,
// transaction behavior and the possibility of a committed but lost response.
function faultDb(pattern, method, after = false, count = 1) {
  const real = env.DB;
  const wrap = (statement) => ({ ...statement,
    bind: (...args) => wrap(statement.bind(...args)),
    [method]: async (...args) => {
      if (count > 0 && pattern.test(statement.query)) {
        count -= 1;
        if (after) await statement[method](...args);
        throw new Error('D1 response lost');
      }
      return statement[method](...args);
    },
  });
  env.DB = { ...real, prepare: (query) => wrap(real.prepare(query)) };
  return () => { env.DB = real; };
}

it('retries an existing court player after a definite Telegram 500', async () => {
  await joinBooking(env, -123, 1, actor);
  response = { ok: false, error_code: 500, description: 'Internal Server Error' };
  await notifyRosterOfChange(env, -123, booking(), actor, 'joined', 1, { tellActor: false });
  expect(sends).toHaveLength(1);
  expect(rows()[0]).toMatchObject({ state: 'pending', attempts: 1, user_id: 5 });
  expect(await nextPrivateNoticeDue(env)).toBe(now + MINUTE);
  response = { ok: true, result: { ephemeral_message_id: 89 } };
  await tick();
  expect(sends).toHaveLength(2);
  expect(sends.every((send) => send.ephemeral_message_parameters.receiver_user_id === 5)).toBe(true);
  expect(rows()[0]).toMatchObject({ state: 'done', outcome: 'private', attempts: 2 });
  await tick(now + 2 * MINUTE);
  expect(sends).toHaveLength(2);
});

it('never retries accepted, timed-out, network-ambiguous, or permanently refused sends', async () => {
  for (const outcome of [
    { ok: true, result: { ephemeral_message_id: 99 } },
    Object.assign(new Error('timeout'), { name: 'AbortError' }),
    new TypeError('connection reset'),
    { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' },
  ]) {
    response = outcome;
    await queuePrivateNotice(env, notice());
  }
  expect(sends).toHaveLength(4);
  await tick();
  expect(sends).toHaveLength(4);
  expect(rows().map((row) => row.outcome).sort()).toEqual(['private', 'refused', 'uncertain', 'uncertain']);
});

it('does not duplicate a notice under overlapping maintenance passes', async () => {
  response = { ok: false, error_code: 500 };
  await queuePrivateNotice(env, notice());
  response = { ok: true, result: { ephemeral_message_id: 89 } };
  vi.setSystemTime(now + MINUTE);
  await Promise.all([retryPrivateNotices(env, Date.now()), retryPrivateNotices(env, Date.now())]);
  expect(sends).toHaveLength(2);
});

it('stops retrying when the intended other player has left', async () => {
  response = { ok: false, error_code: 500 };
  await queuePrivateNotice(env, notice());
  sql.prepare('DELETE FROM booking_players WHERE user_id = 5').run();
  response = { ok: true, result: { ephemeral_message_id: 89 } };
  await tick();
  expect(sends).toHaveLength(1);
  expect(rows()[0]).toMatchObject({ state: 'done', outcome: 'obsolete' });
  expect(await nextPrivateNoticeDue(env)).toBe(now + 3 * HOUR);
});

it('drops an obsolete actor leaver receipt after a subsequent Join', async () => {
  await joinBooking(env, -123, 1, actor);
  const left = await leaveBooking(env, -123, 1, actor);
  response = { ok: false, error_code: 500 };
  await queuePrivateNotice(env, notice({ userId: 6, allowAbsent: true, undoToken: left.undo,
    replyMarkup: { inline_keyboard: [[{ text: 'Undo', callback_data: `sb:undo:${left.undo}` }],
      [{ text: 'OK', callback_data: 'sb:ok' }]] } }));
  expect(sends[0].reply_markup.inline_keyboard[0][0].text).toBe('Undo');
  await joinBooking(env, -123, 1, actor);
  response = { ok: true, result: { ephemeral_message_id: 89 } };
  await tick();
  expect(sends).toHaveLength(1);
  expect(rows()[0]).toMatchObject({ state: 'done', outcome: 'obsolete' });
});

it('preserves a valid Undo token in an absent actor receipt retry', async () => {
  await joinBooking(env, -123, 1, actor);
  const left = await leaveBooking(env, -123, 1, actor);
  response = { ok: false, error_code: 500 };
  await queuePrivateNotice(env, notice({ userId: 6, allowAbsent: true, undoToken: left.undo,
    replyMarkup: { inline_keyboard: [[{ text: 'Undo', callback_data: `sb:undo:${left.undo}` }]] } }));
  response = { ok: true, result: { ephemeral_message_id: 89 } };
  await tick();
  expect(sends[1].reply_markup.inline_keyboard[0][0].callback_data).toBe(`sb:undo:${left.undo}`);
});

it('recovers an unpersisted initial job through the independent queue exactly once', async () => {
  const restore = faultDb(/INSERT OR IGNORE INTO private_notice_retries/, 'run');
  expect(await queuePrivateNotice(env, notice())).toBe('queued');
  expect(sends).toHaveLength(0);
  expect(jobs[0].type).toBe('private-notice-create');
  restore();
  await consumePrivateNoticeRecovery(env, jobs[0]);
  await consumePrivateNoticeRecovery(env, jobs[0]);
  expect(sends).toHaveLength(1);
  expect(rows()[0].outcome).toBe('private');
});

it('deduplicates create recovery when D1 committed its enqueue before losing the response', async () => {
  const restore = faultDb(/INSERT OR IGNORE INTO private_notice_retries/, 'run', true);
  await queuePrivateNotice(env, notice());
  restore();
  await tick(now);
  expect(sends).toHaveLength(1);
  await consumePrivateNoticeRecovery(env, jobs[0]);
  expect(sends).toHaveLength(1);
});

it('releases a committed claim whose response was lost before any HTTP send', async () => {
  faultDb(/UPDATE private_notice_retries AS n SET state = 'sending'/, 'first', true);
  expect(await queuePrivateNotice(env, notice())).toBe('failed');
  expect(sends).toHaveLength(0);
  expect(rows()[0].state).toBe('pending');
  await tick();
  expect(sends).toHaveLength(1);
});

it('recovers an explicit failure whose D1 release failed, with a token-fenced external job', async () => {
  response = { ok: false, error_code: 500 };
  const restore = faultDb(/UPDATE private_notice_retries SET state = 'pending'/, 'run');
  await queuePrivateNotice(env, notice());
  expect(rows()[0].state).toBe('sending');
  expect(jobs[0]).toMatchObject({ type: 'private-notice-release', id: rows()[0].id,
    claimToken: rows()[0].claim_token });
  restore();
  response = { ok: true, result: { ephemeral_message_id: 89 } };
  // Expiring an ambiguous lease cannot resend it by itself.
  await tick();
  expect(sends).toHaveLength(1);
  expect(rows()[0].outcome).toBe('uncertain');
  await consumePrivateNoticeRecovery(env, jobs[0]);
  await tick();
  expect(sends).toHaveLength(2);
  await consumePrivateNoticeRecovery(env, jobs[0]);
  await tick(now + 3 * MINUTE);
  expect(sends).toHaveLength(2);
});

it('never reopens an accepted send whose completion write failed', async () => {
  faultDb(/UPDATE private_notice_retries SET state = 'done', outcome = \?/, 'run');
  await queuePrivateNotice(env, notice());
  expect(rows()[0].state).toBe('sending');
  await tick();
  expect(rows()[0]).toMatchObject({ state: 'done', outcome: 'uncertain' });
  expect(sends).toHaveLength(1);
});

it('respects allowed physical chats, data-chat changes, and court move/expiry', async () => {
  response = { ok: false, error_code: 500 };
  await queuePrivateNotice(env, notice());
  env.DATA_CHAT_ID = '-999';
  await tick();
  expect(sends).toHaveLength(1);
  expect(rows()[0].outcome).toBe('obsolete');
  delete env.DATA_CHAT_ID;
  env.ALLOWED_CHATS = '-456';
  expect(await queuePrivateNotice(env, notice())).toBe('refused');
  expect(await nextPrivateNoticeDue(env)).toBe(null);
  env.ALLOWED_CHATS = '-123,-456';
  await queuePrivateNotice(env, notice());
  sql.prepare("UPDATE bookings SET court = '5'").run();
  await tick(now + 2 * MINUTE);
  expect(sends).toHaveLength(2);
  await tick(now + 3 * HOUR);
  expect(rows()).toHaveLength(0);
});

it('caps backoff at fifteen minutes and keeps retrying definite failures until expiry', async () => {
  response = { ok: false, error_code: 500 };
  await queuePrivateNotice(env, notice());
  for (const minute of [1, 3, 7, 15, 31]) await tick(now + minute * MINUTE);
  expect(sends).toHaveLength(6);
  expect(rows()[0]).toMatchObject({ state: 'pending', attempts: 6, outcome: null,
    next_attempt_at: now + 46 * MINUTE });
  response = { ok: true, result: { ephemeral_message_id: 89 } };
  await tick(now + 46 * MINUTE);
  expect(sends).toHaveLength(7);
  expect(rows()[0]).toMatchObject({ state: 'done', outcome: 'private' });
});

it('propagates queue-consumer release failures without replacing or acknowledging the durable queue job', async () => {
  response = { ok: false, error_code: 500 };
  const restore = faultDb(/UPDATE private_notice_retries SET state = 'pending'/, 'run');
  await queuePrivateNotice(env, notice());
  restore();
  faultDb(/UPDATE private_notice_retries SET state = 'pending'/, 'run');
  await expect(consumePrivateNoticeRecovery(env, jobs[0])).rejects.toThrow('D1 response lost');
  expect(jobs).toHaveLength(1);
});

it('does not resurrect an old notice when the court is moved away and back', async () => {
  const restore = faultDb(/INSERT OR IGNORE INTO private_notice_retries/, 'run');
  await queuePrivateNotice(env, notice());
  restore();
  sql.prepare("UPDATE bookings SET court = '5' WHERE id = 1").run();
  sql.prepare("UPDATE bookings SET court = '4' WHERE id = 1").run();
  expect(booking().reminder_generation).toBe(2);
  await consumePrivateNoticeRecovery(env, jobs[0]);
  expect(sends).toHaveLength(0);
  expect(rows()).toHaveLength(0);
});

it('queues a fenced release when a recovery claim and its release lose D1 access', async () => {
  const restore = faultDb(/INSERT OR IGNORE INTO private_notice_retries/, 'run');
  await queuePrivateNotice(env, notice());
  restore();
  faultDb(/UPDATE private_notice_retries AS n SET state = 'sending'/, 'first', true);
  faultDb(/UPDATE private_notice_retries SET state = 'pending'/, 'run');
  await consumePrivateNoticeRecovery(env, jobs[0]);
  expect(sends).toHaveLength(0);
  expect(jobs[1]).toMatchObject({ type: 'private-notice-release', claimToken: rows()[0].claim_token });
});

it.each(['timezone', 'roster', 'revision'])('recovers the entire notice burst after one failed %s preparation read', async (kind) => {
  const moved = await joinBooking(env, -123, 1, actor);
  expect(moved.actorRevision).toBeGreaterThan(0);
  const pattern = kind === 'timezone' ? /SELECT tz FROM settings/
    : kind === 'roster' ? /SELECT \* FROM booking_players WHERE booking_id = \? ORDER BY/
      : /SELECT COALESCE\(\(SELECT revision FROM private_notice_actor_versions/;
  const restore = faultDb(pattern, kind === 'roster' ? 'all' : 'first');
  // The board independently reads the timezone too; target this one-read
  // failure at notification preparation rather than racing its board redraw.
  if (kind === 'timezone') await notifyRosterOfChange(env, -123, moved.booking, actor, moved.status, 1,
    { undo: moved.undo, actorRevision: moved.actorRevision });
  else await settleSlotMove(env, -123, moved, actor);
  expect(jobs.find((job) => job.type === 'private-notice-burst')).toBeDefined();
  expect(sends.filter((send) => send.ephemeral_message_parameters)).toHaveLength(0);
  restore();
  const job = jobs.find((item) => item.type === 'private-notice-burst');
  await consumePrivateNoticeRecovery(env, job, notifyRosterOfChange);
  const privateSends = () => sends.filter((send) => send.ephemeral_message_parameters);
  expect(privateSends().map((send) => send.ephemeral_message_parameters.receiver_user_id).sort()).toEqual([5, 6]);
  expect(privateSends().find((send) => send.ephemeral_message_parameters.receiver_user_id === 6).text).toContain('You are on');
  await consumePrivateNoticeRecovery(env, job, notifyRosterOfChange);
  expect(privateSends()).toHaveLength(2);
});

it('propagates a recovered burst preparation failure without recursively publishing another job', async () => {
  const moved = await joinBooking(env, -123, 1, actor);
  const restore = faultDb(/SELECT tz FROM settings/, 'first');
  await notifyRosterOfChange(env, -123, moved.booking, actor, 'joined', 1, { actorRevision: moved.actorRevision });
  restore();
  faultDb(/SELECT tz FROM settings/, 'first');
  await expect(consumePrivateNoticeRecovery(env, jobs[0], notifyRosterOfChange)).rejects.toThrow('D1 response lost');
  expect(jobs).toHaveLength(1);
  expect(sends).toHaveLength(0);
});

it('discards both actor and roster Left retries after the actor rejoins', async () => {
  await joinBooking(env, -123, 1, actor);
  const left = await leaveBooking(env, -123, 1, actor);
  response = { ok: false, error_code: 500 };
  await notifyRosterOfChange(env, -123, left.booking, actor, 'left', 1,
    { undo: left.undo, actorRevision: left.actorRevision });
  expect(sends).toHaveLength(2);
  const joined = await joinBooking(env, -123, 1, actor);
  response = { ok: true, result: { ephemeral_message_id: 89 } };
  await notifyRosterOfChange(env, -123, joined.booking, actor, 'joined', 1,
    { undo: joined.undo, actorRevision: joined.actorRevision });
  expect(sends).toHaveLength(4);
  await tick();
  expect(sends).toHaveLength(4);
  expect(rows().filter((row) => row.outcome === 'obsolete')).toHaveLength(2);
});

it('does not recreate a stale Left action from an independent queue job', async () => {
  await joinBooking(env, -123, 1, actor);
  const left = await leaveBooking(env, -123, 1, actor);
  const restore = faultDb(/INSERT OR IGNORE INTO private_notice_retries/, 'run');
  await queuePrivateNotice(env, notice({ actorRevision: left.actorRevision }));
  restore();
  await joinBooking(env, -123, 1, actor);
  await consumePrivateNoticeRecovery(env, jobs[0]);
  expect(sends).toHaveLength(0);
  expect(rows()).toHaveLength(0);
});

it('keeps a notice valid through another player joining, flags, and idempotent updates', async () => {
  await joinBooking(env, -123, 1, actor);
  response = { ok: false, error_code: 500 };
  await queuePrivateNotice(env, notice());
  await joinBooking(env, -123, 1, { id: 7, username: 'pat' });
  sql.prepare('UPDATE booking_players SET reminder_sent = 1, heads = heads WHERE user_id = 6').run();
  response = { ok: true, result: { ephemeral_message_id: 89 } };
  await tick();
  expect(sends).toHaveLength(2);
  expect(rows()[0].outcome).toBe('private');
});

it('captures admin seating and +1 versions before a preparation failure', async () => {
  sql.prepare(`INSERT INTO ledger (chat_id, slug, user_id, name, amount_cents, reason, created_at)
    VALUES (-123, 'u6', 6, '@mel', 0, 'Known', ?)`).run(now);
  let restore = faultDb(/SELECT tz FROM settings/, 'first');
  await seatPlayer(env, -123, 1, 'u6', 1, 99);
  restore();
  expect(jobs[0]).toMatchObject({ type: 'private-notice-burst', intent: { action: 'added', actorRevision: 1 } });
  const seat = sql.prepare('SELECT id FROM booking_players WHERE user_id = 6').get();
  restore = faultDb(/SELECT tz FROM settings/, 'first');
  await flipPlusOne(env, -123, 1, seat.id);
  restore();
  expect(jobs[1]).toMatchObject({ type: 'private-notice-burst', intent: { action: 'plus', actorRevision: 2 } });
  await consumePrivateNoticeRecovery(env, jobs[0], notifyRosterOfChange);
  expect(sends.filter((send) => send.ephemeral_message_parameters)).toHaveLength(0);
  await consumePrivateNoticeRecovery(env, jobs[1], notifyRosterOfChange);
  expect(sends.filter((send) => send.ephemeral_message_parameters)).toHaveLength(2);
});

it('deduplicates recipients after a recovered burst partially sends before a D1 failure', async () => {
  const moved = await joinBooking(env, -123, 1, actor);
  let restore = faultDb(/SELECT tz FROM settings/, 'first');
  await notifyRosterOfChange(env, -123, moved.booking, actor, 'joined', 1,
    { actorRevision: moved.actorRevision });
  restore();
  restore = faultDb(/INSERT OR IGNORE INTO private_notice_retries/, 'run');
  await expect(consumePrivateNoticeRecovery(env, jobs[0], notifyRosterOfChange)).rejects.toThrow('D1 response lost');
  expect(sends).toHaveLength(1);
  expect(jobs).toHaveLength(1);
  restore();
  await consumePrivateNoticeRecovery(env, jobs[0], notifyRosterOfChange);
  expect(sends).toHaveLength(2);
  expect(sends.map((send) => send.ephemeral_message_parameters.receiver_user_id).sort()).toEqual([5, 6]);
});

it('discards a delayed burst if the actor moved again before its preparation recovers', async () => {
  await joinBooking(env, -123, 1, actor);
  const left = await leaveBooking(env, -123, 1, actor);
  const restore = faultDb(/SELECT tz FROM settings/, 'first');
  await notifyRosterOfChange(env, -123, left.booking, actor, 'left', 1,
    { actorRevision: left.actorRevision, undo: left.undo });
  restore();
  await joinBooking(env, -123, 1, actor);
  await consumePrivateNoticeRecovery(env, jobs[0], notifyRosterOfChange);
  expect(sends).toHaveLength(0);
  expect(rows()).toHaveLength(0);
});

it.each(['leave', 'move'])('rechecks an in-flight private panel after a concurrent %s', async change => {
  const joined = await joinBooking(env, -123, 1, actor);
  const views = [];
  const confirmActor = async view => {
    if (!views.length) {
      if (change === 'leave') {
        const left = await leaveBooking(env, -123, 1, actor);
        await notifyRosterOfChange(env, -123, left.booking, actor, 'left', 1,
          { undo: left.undo, actorRevision: left.actorRevision });
      } else sql.exec("UPDATE bookings SET court = '5' WHERE id = 1");
    }
    views.push(view);
  };
  await notifyRosterOfChange(env, -123, joined.booking, actor, 'joined', 1,
    { confirmActor, undo: joined.undo, actorRevision: joined.actorRevision });
  expect(views).toHaveLength(2);
  expect(views[1].html).toMatch(/out of date/);
  expect(JSON.stringify(views[1])).not.toContain('sb:undo:');
});

it('drops a panel confirmation if the court changed before the edit', async () => {
  const joined = await joinBooking(env, -123, 1, actor);
  sql.exec("UPDATE bookings SET court = '5' WHERE id = 1");
  const confirmActor = vi.fn();
  await notifyRosterOfChange(env, -123, joined.booking, actor, 'joined', 1,
    { confirmActor, undo: joined.undo, actorRevision: joined.actorRevision });
  expect(confirmActor).not.toHaveBeenCalled();
  expect(sends).toHaveLength(0);
});

it.each([false,true])('reconciles a lost commit via Queue only for the current action (obsolete=%s)', async obsolete => {
  const base = env.DB;
  env.DB = { ...base, batch: async statements => {
    await base.batch(statements);
    throw new Error('lost commit response');
  }, prepare(query) {
    if (query.includes('FROM slot_move_proofs p')) throw new Error('read outage');
    return base.prepare(query);
  } };
  await expect(joinBooking(env, -123, 1, actor)).rejects.toThrow('lost commit response');
  expect(jobs).toHaveLength(1);
  env.DB = base;
  if (obsolete) await leaveBooking(env, -123, 1, actor);
  for (let i = 0; i < 2; i++) {
    await recoverSlotReceipt(env, jobs[0], notifyRosterOfChange, vi.fn(), vi.fn());
  }
  expect(sends).toHaveLength(obsolete ? 0 : 2);
  if (!obsolete) expect(JSON.stringify(sends)).toContain('sb:undo:');
});

it('keeps the delivered Undo when post-edit verification is unavailable', async () => {
  const move = await joinBooking(env, -123, 1, actor);
  const views = [];
  await notifyRosterOfChange(env, -123, move.booking, actor, 'joined', 1, {
    undo: move.undo, actorRevision: move.actorRevision, confirmActor: async view => {
      views.push(view);
      faultDb(/SELECT 1 FROM bookings b WHERE b.id/, 'first', false, 2);
    },
  });
  expect(views).toHaveLength(1);
  expect(JSON.stringify(views)).toContain(move.undo);
});

it('releases an explicitly rejected send during Queue recovery even if D1 goes down', async () => {
  let restore = faultDb(/INSERT OR IGNORE INTO private_notice_retries/, 'run');
  await queuePrivateNotice(env, notice());
  restore();
  response = { ok: false, error_code: 500 };
  restore = faultDb(/UPDATE private_notice_retries SET state = 'pending'/, 'run');
  await consumePrivateNoticeRecovery(env, jobs[0]);
  restore();
  expect(jobs[1]).toMatchObject({ type: 'private-notice-release', claimToken: rows()[0].claim_token });
  response = { ok: true, result: { ephemeral_message_id: 90 } };
  await consumePrivateNoticeRecovery(env, jobs[1]);
  await tick();
  expect(sends).toHaveLength(2);
  expect(rows()[0].outcome).toBe('private');
});

it('does not repeat stale availability and tags when retrying a private receipt', async () => {
  const moved = await joinBooking(env, -123, 1, actor);
  response = { ok: false, error_code: 500 };
  await notifyRosterOfChange(env, -123, moved.booking, actor, 'joined', 1,
    { undo: moved.undo, actorRevision: moved.actorRevision });
  expect(sends[0].text).toContain('2/4');
  await joinBooking(env, -123, 1, { id: 7, username: 'pat' });
  response = { ok: true, result: { ephemeral_message_id: 90 } };
  await tick();
  expect(sends).toHaveLength(4);
  for (const retry of sends.slice(2)) {
    expect(retry.text).toContain('Court 4');
    expect(retry.text).not.toMatch(/2\/4|Bob/);
  }
});
