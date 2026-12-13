import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { addBooking, runMaintenance, updateBooking } from '../src/bookings.js';
import { moveOwnSlot, settleSlotMove } from '../src/actions.js';
import { d1, schemaDb } from './d1.js';

const now = Date.UTC(2026, 11, 7, 2), HOUR = 3600000;
let sql, env, requests, nextId;
beforeEach(async () => {
  vi.useFakeTimers({ now, toFake: ['Date'] });
  sql = schemaDb();
  sql.prepare(`INSERT INTO bookings(id,chat_id,court,starts_at,ends_at,reminder_at,
    pre_reminder_at,pre_reminder_sent,created_at)
    VALUES(1,-123,'4',?,?,?,?,1,?)`).run(now + 9 * HOUR, now + 10 * HOUR, now, now + 7 * HOUR, now - HOUR);
  sql.prepare(`INSERT INTO booking_players(booking_id,chat_id,user_id,slug,name,created_at)
    VALUES(1,-123,5,'u5','Bob',?)`).run(now - HOUR);
  env = { DB: d1(sql), ALLOWED_CHATS: '-123', BOT_TOKEN: 'test' };
  requests = [];
  nextId = 500;
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    const method = String(url).split('/').at(-1), body = JSON.parse(init.body);
    requests.push({ method, body });
    return new Response(JSON.stringify({ ok: true, result: method === 'sendMessage'
      ? (body.ephemeral_message_parameters ? { ephemeral_message_id: ++nextId }
        : { message_id: ++nextId }) : true }));
  }));
  await runMaintenance(env, now);
  requests.length = 0;
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); sql.close(); });
const moved = () => ({ court: '4', startsAt: now + 33 * HOUR, endsAt: now + 34 * HOUR,
  reminderAt: now + 60000 });

it('rolls the court move back if detaching its old reminders fails', async () => {
  const before = sql.prepare('SELECT * FROM bookings WHERE id=1').get();
  const prepare = env.DB.prepare;
  let failed = false;
  env.DB.prepare = (query) => {
    const wrap = (statement) => ({ ...statement,
      bind: (...args) => wrap(statement.bind(...args)),
      runSync: () => {
        if (!failed && query.includes('UPDATE sent_messages SET booking_id = NULL')) {
          failed = true;
          throw new Error('temporary reminder-unlink failure');
        }
        return statement.runSync();
      },
    });
    return wrap(prepare(query));
  };
  await expect(updateBooking(env, -123, 1, moved(), null)).rejects.toThrow('temporary reminder-unlink failure');
  expect(failed).toBe(true);
  expect(sql.prepare('SELECT starts_at,reminder_generation FROM bookings WHERE id=1').get())
    .toEqual({ starts_at: before.starts_at, reminder_generation: before.reminder_generation });
  expect(sql.prepare('SELECT booking_id FROM sent_messages WHERE reminder_head IS NOT NULL').get().booking_id)
    .toBe(1);
});

it('keeps a new-generation reminder linked when cron runs immediately after the move commits', async () => {
  const batch = env.DB.batch;
  let interleaved = false;
  env.DB.batch = async (statements) => {
    const results = await batch(statements);
    if (!interleaved && statements[0].query.startsWith('UPDATE bookings SET')) {
      interleaved = true;
      vi.setSystemTime(now + 60000);
      await runMaintenance(env, now + 60000);
    }
    return results;
  };
  expect(await updateBooking(env, -123, 1, moved(), null)).toBe(true);
  expect(interleaved).toBe(true);
  const booking = sql.prepare('SELECT * FROM bookings WHERE id=1').get();
  const reminder = sql.prepare('SELECT * FROM sent_messages WHERE message_id=? AND is_ephemeral=0')
    .get(booking.reminder_message_id);
  expect(reminder.booking_id).toBe(1);
  requests.length = 0;
  const actor = { id: 6, username: 'mel', first_name: 'Mel' };
  const joined = await moveOwnSlot(env, -123, 1, actor, 'join');
  await settleSlotMove(env, -123, joined, actor);
  expect(requests.some((r) => r.method === 'editMessageText'
    && r.body.message_id === reminder.message_id && r.body.text.includes('@mel'))).toBe(true);
});

it('keeps private screenshot copies attached for cleanup when a move is refused', async () => {
  sql.prepare(`INSERT INTO sent_messages
    (chat_id,receiver_user_id,message_id,is_ephemeral,delete_after,created_at,booking_id)
    VALUES (-123,5,999,1,?,?,1)`).run(now + 10 * HOUR, now);
  sql.prepare(`INSERT INTO bookings(id,chat_id,court,starts_at,ends_at,reminder_at,pre_reminder_at,created_at)
    VALUES(2,-123,'4',?,?,?,?,?)`).run(moved().startsAt, moved().endsAt, now, now, now);
  await expect(updateBooking(env, -123, 1, moved(), null)).rejects.toThrow();
  expect(sql.prepare('SELECT booking_id FROM sent_messages WHERE message_id=999').get().booking_id).toBe(1);
});

it('rolls back creation, audit and roster together if the crop fails', async () => {
  sql.exec("CREATE TRIGGER reject_crop BEFORE INSERT ON booking_screenshot_crops BEGIN SELECT RAISE(ABORT,'bad crop'); END;");
  await expect(addBooking(env, -123, moved(), { id: 8, first_name: 'Sam' }, null,
    { screenshot: new Uint8Array([1]).buffer })).rejects.toThrow('bad crop');
  expect(sql.prepare('SELECT count(*) n FROM bookings').get().n).toBe(1);
  expect(sql.prepare('SELECT count(*) n FROM booking_players WHERE user_id=8').get().n).toBe(0);
  expect(sql.prepare("SELECT count(*) n FROM booking_audit WHERE action='added'").get().n).toBe(0);
});
