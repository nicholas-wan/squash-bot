import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { kickPlayer, moveOwnSlot, settleSlotMove } from '../src/actions.js';
import { runMaintenance, updateBooking } from '../src/bookings.js';
import { clearAdminCache } from '../src/players.js';
import { d1, schemaDb } from './d1.js';

const HOUR = 3600000;
const now = Date.UTC(2026, 8, 10, 2); // Thu 10 Sep 2026, 10am SGT
const startsAt = now + 9 * HOUR; // 7pm
const MEMBER = { id: 6, first_name: 'Mel', username: 'mel' };

let sql, env, requests;
const json = (body) => new Response(JSON.stringify(body), {
  headers: { 'Content-Type': 'application/json' },
});

beforeEach(() => {
  vi.useFakeTimers({ now, toFake: ['Date'] });
  clearAdminCache();
  sql = schemaDb();
  env = { BOT_TOKEN: '42:test', ALLOWED_CHATS: '-123', DB: d1(sql) };
  requests = [];
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    const method = String(url).split('/').at(-1);
    const body = JSON.parse(init.body);
    requests.push({ method, body });
    if (method === 'getChatMember') return json({ ok: true, result: { status: 'member' } });
    if (method === 'sendMessage') {
      const id = 500 + requests.length;
      return json({ ok: true, result: body.ephemeral_message_parameters?.receiver_user_id
        ? { ephemeral_message_id: id } : { message_id: id } });
    }
    return json({ ok: true, result: true });
  }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  sql.close();
});

// A court whose day reminder is due now, with Bob already on it.
function bookCourt({ seated = true } = {}) {
  sql.prepare(`INSERT INTO bookings
    (id, chat_id, court, starts_at, ends_at, reminder_at, reminder_sent, pre_reminder_at,
     pre_reminder_sent, capacity, created_by_user_id, created_by_name, created_at)
    VALUES (1, -123, '4', ?, ?, ?, 0, ?, 1, 4, 5, 'Bob', ?)`)
    .run(startsAt, startsAt + HOUR, now, startsAt - 2 * HOUR, now - 24 * HOUR);
  if (seated) {
    sql.prepare(`INSERT INTO booking_players (booking_id, chat_id, user_id, slug, name, created_at)
      VALUES (1, -123, 5, '@bob', 'Bob', ?)`).run(now - 24 * HOUR);
  }
}

const groupSends = () => requests.filter((request) => request.method === 'sendMessage'
  && !request.body.ephemeral_message_parameters);
const edits = (messageId) => requests.filter((request) => request.method === 'editMessageText'
  && request.body.message_id === messageId && request.body.text.includes('Squash today!'));

async function sendReminder() {
  await runMaintenance(env, now);
  const reminders = groupSends().filter((request) => request.body.text.includes('Squash today!'));
  expect(reminders).toHaveLength(1);
  const row = sql.prepare('SELECT * FROM sent_messages WHERE booking_id = 1').get();
  expect(row).toBeTruthy();
  requests.length = 0;
  // Anyone seated from here on joined after the reminder went out.
  vi.setSystemTime(now + 60000);
  return row;
}

async function move(action, from = MEMBER) {
  const result = await moveOwnSlot(env, -123, 1, from, action);
  expect(result.changed).toBe(true);
  await settleSlotMove(env, -123, result, from);
}

it('adds a late joiner to the reminder already in the group instead of sending another', async () => {
  bookCourt();
  const reminder = await sendReminder();
  expect(reminder.reminder_head).toContain('Squash today!');
  expect(reminder.reminder_head).not.toContain('👥');

  await move('join');
  const [edit] = edits(reminder.message_id);
  expect(edit.body.chat_id).toBe(-123);
  expect(edit.body.text).toBe(`${reminder.reminder_head}\n👥 `
    + '<a href="tg://user?id=5">Bob</a>, <a href="tg://user?id=6">@mel</a>');
  expect(groupSends().filter((request) => request.body.text.includes('Squash'))).toHaveLength(0);

  // Nothing new goes out on the next tick either: the join came after the reminder.
  await runMaintenance(env, now + 120000);
  expect(groupSends().filter((request) => request.body.text.includes('Squash'))).toHaveLength(0);
});

it('takes a leaver, or a player an admin removes, off the reminder', async () => {
  bookCourt();
  const reminder = await sendReminder();
  await move('join');
  requests.length = 0;
  await move('leave');
  expect(edits(reminder.message_id).at(-1).body.text).not.toContain('mel');

  requests.length = 0;
  const bob = sql.prepare('SELECT id FROM booking_players WHERE user_id = 5').get();
  await kickPlayer(env, -123, 1, bob.id);
  // With nobody left the roster line goes, as it does on a fresh reminder.
  expect(edits(reminder.message_id).at(-1).body.text).toBe(reminder.reminder_head);
});

it('leaves a moved court\'s old reminder alone, since it names the old time', async () => {
  bookCourt();
  const reminder = await sendReminder();
  const later = startsAt + HOUR;
  expect(await updateBooking(env, -123, 1, {
    court: '4', startsAt: later, endsAt: later + HOUR, reminderAt: now + HOUR,
  }, null)).toBe(true);
  expect(sql.prepare('SELECT booking_id FROM sent_messages WHERE id = ?').get(reminder.id))
    .toEqual({ booking_id: null });
  requests.length = 0;
  await move('join');
  expect(edits(reminder.message_id)).toHaveLength(0);
});

it('does not track a reminder for a court with no roster, which tags its booker instead', async () => {
  bookCourt({ seated: false });
  await runMaintenance(env, now);
  expect(groupSends().filter((request) => request.body.text.includes('Squash today!'))).toHaveLength(1);
  expect(sql.prepare('SELECT COUNT(*) AS n FROM sent_messages WHERE booking_id IS NOT NULL').get().n)
    .toBe(0);
});

it('answers the tap even when Telegram will not take the edit', async () => {
  bookCourt();
  const reminder = await sendReminder();
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    const method = String(url).split('/').at(-1);
    if (method === 'editMessageText') {
      return json({ ok: false, error_code: 400, description: 'Bad Request: message to edit not found' });
    }
    const body = JSON.parse(init.body);
    return json({ ok: true, result: method === 'sendMessage' ? { message_id: 900 } : true, body });
  }));
  await expect(move('join')).resolves.toBeUndefined();
  expect(sql.prepare('SELECT COUNT(*) AS n FROM booking_players WHERE booking_id = 1').get().n).toBe(2);
  expect(sql.prepare('SELECT booking_id FROM sent_messages WHERE id = ?').get(reminder.id).booking_id)
    .toBe(1);
});

it('moves the updates to the 2-hour reminder once it replaces the morning one', async () => {
  bookCourt();
  const day = await sendReminder();
  const twoHours = startsAt - 2 * HOUR;
  sql.prepare('UPDATE bookings SET pre_reminder_sent = 0').run();
  sql.prepare('UPDATE booking_players SET pre_reminder_sent = 0').run();
  vi.setSystemTime(twoHours);
  await runMaintenance(env, twoHours);
  expect(requests.filter((request) => request.method === 'deleteMessage')
    .map((request) => request.body.message_id)).toContain(day.message_id);
  const [later] = sql.prepare('SELECT * FROM sent_messages WHERE booking_id = 1').all();
  expect(later.reminder_head).toContain('Squash in 2 hours!');

  requests.length = 0;
  vi.setSystemTime(twoHours + 60000);
  await move('join');
  const edited = requests.filter((request) => request.method === 'editMessageText'
    && request.body.text.includes('Squash'));
  expect(edited.map((request) => request.body.message_id)).toEqual([later.message_id]);
  expect(edited[0].body.text).toContain('@mel');
});

it('catches up a reminder whose roster changed while it was being sent', async () => {
  bookCourt();
  const send = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    const body = JSON.parse(init.body);
    // Mel joins after the roster was read for the reminder but before it lands.
    if (String(url).endsWith('/sendMessage') && body.text.includes('Squash today!')) {
      sql.prepare(`INSERT INTO booking_players (booking_id, chat_id, user_id, slug, name, created_at)
        VALUES (1, -123, 6, '@mel', '@mel', ?)`).run(now + 1);
    }
    return send(url, init);
  }));
  await runMaintenance(env, now);
  const [sent] = groupSends().filter((request) => request.body.text.includes('Squash today!'));
  expect(sent.body.text).not.toContain('@mel');
  const caughtUp = requests.filter((request) => request.method === 'editMessageText'
    && request.body.text.includes('Squash today!'));
  expect(caughtUp).toHaveLength(1);
  expect(caughtUp[0].body.text).toContain('@mel');
});
