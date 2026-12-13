import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { joinBooking, leaveBooking, rememberPlayer } from '../src/players.js';
import { undoOwnSlot } from '../src/slot-undo.js';
import { d1, schemaDb } from './d1.js';

const now = Date.UTC(2026, 11, 7, 2);
const HOUR = 3600000;
const actor = { id: 6, username: 'mel', first_name: 'Mel' };
let sql, env;

beforeEach(() => {
  vi.useFakeTimers({ now, toFake: ['Date'] });
  sql = schemaDb();
  sql.exec(readFileSync(new URL('../migrations/025-slot-undos.sql', import.meta.url), 'utf8'));
  env = { DB: d1(sql), ALLOWED_CHATS: '-123,-456', DATA_CHAT_ID: '-123' };
  sql.prepare(`INSERT INTO bookings
    (id, chat_id, court, starts_at, ends_at, reminder_at, pre_reminder_at, capacity, created_at)
    VALUES (1, -123, '4', ?, ?, ?, ?, 4, ?)`)
    .run(now + 3 * HOUR, now + 4 * HOUR, now - HOUR, now + HOUR, now - 2 * HOUR);
});
afterEach(() => { vi.useRealTimers(); sql.close(); });

function seat({ userId = 6, slug = '@mel', heads = 1 } = {}) {
  return sql.prepare(`INSERT INTO booking_players
    (booking_id, chat_id, user_id, slug, name, added_by_user_id, heads, created_at)
    VALUES (1, -123, ?, ?, 'Mel', 99, ?, ?)`).run(userId, slug, heads, now - HOUR);
}
const actorRows = () => sql.prepare('SELECT * FROM booking_players WHERE user_id = 6').all();
const undo = (token, from = actor, chatId = -123, bookingId = null) =>
  undoOwnSlot(env, chatId, token, from, bookingId);

it('captures a joined seat durably and allows exactly one reversal', async () => {
  const joined = await joinBooking(env, -123, 1, actor);
  expect(joined).toMatchObject({ status: 'joined', heads: 1 });
  expect(joined.undo).toMatch(/^[a-f0-9]{24}$/);
  const record = sql.prepare('SELECT * FROM slot_undos WHERE token = ?').get(joined.undo);
  expect(JSON.parse(record.before_state)).toEqual([]);
  expect(JSON.parse(record.after_state)[0]).toMatchObject({ user_id: 6, heads: 1 });
  // A different Worker/database wrapper must be able to consume the receipt.
  const reversed = await undoOwnSlot({ ...env, DB: d1(sql) }, -123, joined.undo, actor);
  expect(reversed).toMatchObject({ status: 'left', booking: { id: 1 }, heads: 1 });
  expect(reversed.undo).toBeUndefined();
  expect(actorRows()).toEqual([]);
  expect((await undo(joined.undo)).status).toBe('undo-expired');
});

it('restores the complete two-seat Leave snapshot, including row identity and sponsor', async () => {
  seat({ heads: 2 });
  const before = actorRows()[0];
  const left = await leaveBooking(env, -123, 1, actor);
  expect(left).toMatchObject({ status: 'left', heads: 2 });
  expect(actorRows()).toEqual([]);
  expect(await undo(left.undo)).toMatchObject({ status: 'joined', heads: 2 });
  expect(actorRows()[0]).toMatchObject({ id: before.id, heads: 2, added_by_user_id: 99,
    created_at: before.created_at, slug: before.slug, name: before.name });
  expect((await undo(left.undo)).status).toBe('undo-expired');
});

it('requires room for every restored share and allows retry after capacity becomes available', async () => {
  seat({ heads: 2 });
  const left = await leaveBooking(env, -123, 1, actor);
  seat({ userId: 7, slug: '@pat', heads: 3 });
  expect((await undo(left.undo)).status).toBe('full');
  expect(actorRows()).toEqual([]);
  sql.prepare('UPDATE booking_players SET heads = 2 WHERE user_id = 7').run();
  expect(await undo(left.undo)).toMatchObject({ status: 'joined', heads: 2 });
});

it('binds the token to its actor, originating chat, and API booking scope', async () => {
  const joined = await joinBooking(env, -123, 1, actor);
  expect((await undo(joined.undo, { ...actor, id: 7 })).status).toBe('undo-expired');
  expect((await undo(joined.undo, actor, -456)).status).toBe('undo-expired');
  expect((await undo(joined.undo, actor, -123, 2)).status).toBe('undo-expired');
  expect(actorRows()).toHaveLength(1);
  expect((await undo(joined.undo, actor, -123, 1)).status).toBe('left');
});

it('refuses an old Join receipt after Leave and a new Join', async () => {
  const first = await joinBooking(env, -123, 1, actor);
  await leaveBooking(env, -123, 1, actor);
  const next = await joinBooking(env, -123, 1, actor);
  expect((await undo(first.undo)).status).toBe('undo-expired');
  expect(actorRows()).toHaveLength(1);
  expect((await undo(next.undo)).status).toBe('left');
});

it('refuses an old Leave receipt after an admin seats and removes the actor again', async () => {
  seat();
  const left = await leaveBooking(env, -123, 1, actor);
  seat();
  sql.prepare('DELETE FROM booking_players WHERE user_id = 6').run();
  expect((await undo(left.undo)).status).toBe('undo-expired');
  expect(actorRows()).toEqual([]);
});

it('does not undo an admin amendment to the joined seat', async () => {
  const joined = await joinBooking(env, -123, 1, actor);
  sql.prepare('UPDATE booking_players SET heads = 2 WHERE user_id = 6').run();
  expect((await undo(joined.undo)).status).toBe('undo-expired');
  expect(actorRows()[0].heads).toBe(2);
});

it('does not invalidate Undo when maintenance marks reminder delivery flags', async () => {
  const joined = await joinBooking(env, -123, 1, actor);
  sql.prepare('UPDATE booking_players SET reminder_sent = 1, pre_reminder_sent = 1').run();
  expect((await undo(joined.undo)).status).toBe('left');
});

it('does not invalidate Undo on an idempotent identity refresh', async () => {
  const joined = await joinBooking(env, -123, 1, actor);
  await rememberPlayer(env, actor);
  sql.prepare(`UPDATE booking_players SET user_id = user_id, slug = slug, name = name,
    heads = heads, created_at = created_at WHERE user_id = 6`).run();
  expect((await undo(joined.undo)).status).toBe('left');
});

it('does not allow two concurrent attempts to reverse the same token twice', async () => {
  seat({ heads: 2 });
  const left = await leaveBooking(env, -123, 1, actor);
  const outcomes = await Promise.all([undo(left.undo), undo(left.undo)]);
  expect(outcomes.map((result) => result.status).sort()).toEqual(['joined', 'undo-expired']);
  expect(actorRows()).toHaveLength(1);
  expect(actorRows()[0].heads).toBe(2);
});

it('locks Undo exactly when the court starts', async () => {
  const joined = await joinBooking(env, -123, 1, actor);
  vi.setSystemTime(now + 3 * HOUR);
  expect((await undo(joined.undo)).status).toBe('started');
  expect(actorRows()).toHaveLength(1);
});

it('invalidates receipts when a court is moved or deleted', async () => {
  const joined = await joinBooking(env, -123, 1, actor);
  sql.prepare("UPDATE bookings SET court = '5' WHERE id = 1").run();
  expect((await undo(joined.undo)).status).toBe('undo-expired');
  const left = await leaveBooking(env, -123, 1, actor);
  sql.prepare('DELETE FROM bookings WHERE id = 1').run();
  expect((await undo(left.undo)).status).toBe('undo-expired');
  expect(sql.prepare('SELECT count(*) AS count FROM slot_undos').get().count).toBe(0);
});

it('keeps the existing valid receipt on a refused duplicate Join', async () => {
  const joined = await joinBooking(env, -123, 1, actor);
  const again = await joinBooking(env, -123, 1, actor);
  expect(again.status).toBe('already');
  expect(again.undo).toBeUndefined();
  expect(sql.prepare('SELECT count(*) AS count FROM slot_undos').get().count).toBe(1);
  expect((await undo(joined.undo)).status).toBe('left');
});

it('restores a provisional +1 seat under the verified numeric actor identity', async () => {
  seat({ userId: null, heads: 2 });
  const left = await leaveBooking(env, -123, 1, actor);
  expect(await undo(left.undo, { ...actor, username: 'renamed' })).toMatchObject({ status: 'joined', heads: 2 });
  expect(actorRows()[0]).toMatchObject({ heads: 2, user_id: 6 });
  expect((await leaveBooking(env, -123, 1, { ...actor, username: 'renamed' })).status).toBe('left');
});

it('rejects malformed tokens and cannot mint a receipt on a refused full-court Join', async () => {
  seat({ userId: 7, slug: '@pat', heads: 4 });
  const joined = await joinBooking(env, -123, 1, actor);
  expect(joined.status).toBe('full');
  expect(joined.undo).toBeUndefined();
  expect(sql.prepare('SELECT count(*) AS count FROM slot_undos').get().count).toBe(0);
  for (const token of [null, '', '../bad', 'a'.repeat(25)]) {
    expect((await undo(token)).status).toBe('undo-expired');
  }
});

it.each(['join','leave'])('recovers a committed %s and its Undo after both responses are lost', async action => {
  if (action === 'leave') seat({ heads: 2 });
  const batch = env.DB.batch;
  let writes = 0;
  env.DB.batch = async statements => {
    await batch(statements);
    writes++;
    throw new Error('response lost');
  };
  const move = await (action === 'join' ? joinBooking : leaveBooking)(env, -123, 1, actor);
  expect(move.status).toBe(action === 'join' ? 'joined' : 'left');
  expect(move.heads).toBe(action === 'join' ? 1 : 2);
  expect(move.undo).toMatch(/^[a-f0-9]{24}$/);
  const undo = await undoOwnSlot(env, -123, move.undo, actor);
  expect(undo.status).toBe(action === 'join' ? 'left' : 'joined');
  expect(undo.heads).toBe(move.heads);
  expect(undo.actorRevision).toBeGreaterThan(move.actorRevision);
  expect(writes).toBe(2);
  expect(sql.prepare('SELECT * FROM slot_undos').all()).toHaveLength(0);
  sql.exec('DELETE FROM bookings');
  expect(sql.prepare('SELECT * FROM slot_move_proofs').all()).toHaveLength(0);
});

it('does not infer a successful Join from a rolled back transaction', async () => {
  env.DB.batch = async () => { throw new Error('rolled back'); };
  await expect(joinBooking(env, -123, 1, actor)).rejects.toThrow('rolled back');
  expect(sql.prepare('SELECT * FROM booking_players').all()).toHaveLength(0);
});

it('recovers a provisional seat Leave by numeric actor after a lost commit response', async () => {
  seat({ userId: null, heads: 2 });
  const batch = env.DB.batch;
  env.DB.batch = async statements => {
    await batch(statements);
    throw new Error('response lost');
  };
  const left = await leaveBooking(env, -123, 1, actor);
  expect(left).toMatchObject({ status: 'left', heads: 2, actorRevision: 1 });
  expect(await undo(left.undo)).toMatchObject({ status: 'joined', heads: 2 });
});
