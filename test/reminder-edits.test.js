import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { kickPlayer, moveOwnSlot, settleSlotMove } from '../src/actions.js';
import { consumeReminderRecovery, refreshReminders, runMaintenance, updateBooking } from '../src/bookings.js';
import { clearAdminCache } from '../src/players.js';
import worker from '../src/index.js';
import { d1, schemaDb } from './d1.js';
import { nextMaintenanceDue, runScheduledMaintenance } from '../src/maintenance-schedule.js';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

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

it.each(['reminder', 'pre_reminder'])('does not resend %s when the last player leaves', async column => {
  bookCourt();
  if (column === 'pre_reminder') {
    sql.exec('UPDATE bookings SET reminder_sent = 1, pre_reminder_sent = 0');
    vi.setSystemTime(startsAt - 2 * HOUR);
  }
  await runMaintenance(env, Date.now());
  expect(sql.prepare('SELECT * FROM bookings').get()[column + '_sent']).toBe(1);
  await move('leave', { id: 5, username: 'bob' });
  expect(sql.prepare('SELECT COUNT(*) AS n FROM booking_players').get().n).toBe(0);
  await runMaintenance(env, Date.now() + 60000);
  expect(groupSends().filter(({ body }) => /Squash (today|in 2 hours)!/.test(body.text))).toHaveLength(1);
});

it('tracks an empty court without tagging its booker, and adds a later joiner', async () => {
  bookCourt({ seated: false });
  await runMaintenance(env, now);
  const reminders = groupSends().filter((request) => request.body.text.includes('Squash today!'));
  expect(reminders).toHaveLength(1);
  expect(reminders[0].body.text).not.toContain('tg://user');
  expect(sql.prepare('SELECT COUNT(*) AS n FROM sent_messages WHERE booking_id IS NOT NULL').get().n)
    .toBe(1);
  const reminder = sql.prepare('SELECT * FROM sent_messages WHERE booking_id = 1').get();
  requests.length = 0;
  vi.setSystemTime(now + 60000);
  await move('join');
  expect(edits(reminder.message_id).at(-1).body.text).toContain('@mel');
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

it('reconciles tracked reminders with the roster during an authenticated admin refresh', async () => {
  bookCourt();
  const reminder = await sendReminder();
  sql.prepare(`INSERT INTO booking_players (booking_id, chat_id, user_id, slug, name, created_at)
    VALUES (1, -123, 6, '@mel', '@mel', ?)`).run(now + 1);
  env.ADMIN_SECRET = 'admin-test';
  const refused = await worker.fetch(new Request('https://squash.test/refresh', { method: 'POST' }), env);
  expect(refused.status).toBe(403);
  expect(edits(reminder.message_id)).toHaveLength(0);
  const refreshed = await worker.fetch(new Request('https://squash.test/refresh', {
    method: 'POST', headers: { Authorization: 'Bearer admin-test' },
  }), env);
  expect(refreshed.status).toBe(200);
  expect(edits(reminder.message_id).at(-1).body.text).toContain('@mel');
});

it('durably retries a failed roster edit on the next scheduled tick', async () => {
  bookCourt();
  const reminder = await sendReminder();
  const fetch = globalThis.fetch;
  let fail = true;
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    if (String(url).endsWith('/editMessageText') && JSON.parse(init.body).message_id === reminder.message_id && fail) {
      requests.push({ method: 'editMessageText', body: JSON.parse(init.body) });
      return json({ ok: false, error_code: 500, description: 'Internal Server Error' });
    }
    return fetch(url, init);
  }));
  // Cache a distant deadline first. The roster trigger must wake it.
  sql.prepare('UPDATE maintenance_schedule SET next_due = ?').run(startsAt);
  await move('join');
  expect(sql.prepare('SELECT next_due FROM maintenance_schedule').get().next_due).toBeLessThanOrEqual(now + 120000);
  const pending = sql.prepare('SELECT * FROM sent_messages WHERE id = ?').get(reminder.id);
  expect(pending.reminder_revision).toBeGreaterThan(pending.reminder_synced_revision);
  expect(await nextMaintenanceDue(env, now + 60000)).toBe(now + 120000);
  fail = false;
  requests.length = 0;
  vi.setSystemTime(now + 120000);
  const result = await runScheduledMaintenance(env, runMaintenance, async () => {}, now + 120000);
  expect(result.skipped).toBe(false);
  expect(edits(reminder.message_id).at(-1).body.text).toContain('@mel');
  const synced = sql.prepare('SELECT * FROM sent_messages WHERE id = ?').get(reminder.id);
  expect(synced.reminder_synced_revision).toBe(synced.reminder_revision);
  requests.length = 0;
  await runMaintenance(env, now + 180000);
  expect(edits(reminder.message_id)).toHaveLength(0);
});

it('repairs a roster mutation even when its webhook never reaches the notification code', async () => {
  bookCourt();
  const reminder = await sendReminder();
  sql.prepare(`INSERT INTO booking_players (booking_id,chat_id,user_id,slug,name,created_at)
    VALUES (1,-123,6,'u6','Mel',?)`).run(now + 60000);
  await runMaintenance(env, now + 60000);
  expect(edits(reminder.message_id).at(-1).body.text).toContain('Mel');
});

it('keeps a roster change made while an edit is in flight pending for another pass', async () => {
  bookCourt();
  const reminder = await sendReminder();
  sql.prepare("UPDATE booking_players SET name = 'Bob renamed'").run();
  const fetch = globalThis.fetch;
  let changed = false;
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    if (!changed && String(url).endsWith('/editMessageText') && JSON.parse(init.body).message_id === reminder.message_id) {
      changed = true;
      sql.prepare(`INSERT INTO booking_players (booking_id,chat_id,user_id,slug,name,created_at)
        VALUES (1,-123,6,'u6','Mel',?)`).run(now + 60000);
    }
    return fetch(url, init);
  }));
  await runMaintenance(env, now + 60000);
  const row = sql.prepare('SELECT * FROM sent_messages WHERE id = ?').get(reminder.id);
  expect(row.reminder_revision).toBeGreaterThan(row.reminder_synced_revision);
  requests.length = 0;
  await runMaintenance(env, now + 120000);
  expect(edits(reminder.message_id).at(-1).body.text).toContain('Mel');
});

it('does not resend either reminder when its last player leaves after delivery', async () => {
  bookCourt();
  const reminder = await sendReminder();
  expect(sql.prepare('SELECT reminder_sent FROM bookings').get().reminder_sent).toBe(1);
  const bob = sql.prepare('SELECT id FROM booking_players').get();
  await kickPlayer(env, -123, 1, bob.id);
  requests.length = 0;
  await runMaintenance(env, now + 120000);
  expect(groupSends().filter((r) => r.body.text.includes('Squash today!'))).toHaveLength(0);
  expect(sql.prepare('SELECT * FROM sent_messages WHERE id = ?').get(reminder.id).booking_id).toBe(1);
});

it('retries deleting a superseded morning reminder promptly after Telegram recovers', async () => {
  bookCourt();
  const reminder = await sendReminder();
  sql.prepare('UPDATE bookings SET pre_reminder_sent = 0').run();
  sql.prepare('UPDATE booking_players SET pre_reminder_sent = 0').run();
  const fetch = globalThis.fetch;
  let fail = true;
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    if (fail && String(url).endsWith('/deleteMessage') && JSON.parse(init.body).message_id === reminder.message_id) {
      return json({ ok: false, error_code: 500, description: 'Internal Server Error' });
    }
    return fetch(url, init);
  }));
  const twoHours = startsAt - 2 * HOUR;
  vi.setSystemTime(twoHours);
  await runMaintenance(env, twoHours);
  const retired = sql.prepare('SELECT * FROM sent_messages WHERE id = ?').get(reminder.id);
  expect(retired.booking_id).toBeNull();
  expect(retired.delete_after).toBe(twoHours);
  expect(await nextMaintenanceDue(env, twoHours)).toBe(twoHours + 60000);
  fail = false;
  requests.length = 0;
  vi.setSystemTime(twoHours + 60000);
  await runMaintenance(env, twoHours + 60000);
  expect(requests.some((r) => r.method === 'deleteMessage' && r.body.message_id === reminder.message_id)).toBe(true);
  expect(sql.prepare('SELECT * FROM sent_messages WHERE id = ?').get(reminder.id)).toBeUndefined();
  expect(groupSends().filter((r) => /Squash (today|in 2)/.test(r.body.text))).toHaveLength(0);
});

it('does not edit pending reminders in chats outside the allowlist', async () => {
  bookCourt();
  const reminder = await sendReminder();
  sql.prepare("UPDATE booking_players SET name = 'Changed'").run();
  env.ALLOWED_CHATS = '-999';
  await runMaintenance(env, now + 60000);
  expect(edits(reminder.message_id)).toHaveLength(0);
});

it('safely retries a reminder after removing a copy whose tracking preparation failed', async () => {
  bookCourt();
  const prepare = env.DB.prepare;
  env.DB.prepare = (query) => {
    if (query.includes('INSERT INTO sent_messages') && query.includes('reminder_head')) throw new Error('tracking prepare failed');
    return prepare(query);
  };
  await runMaintenance(env, now);
  await runMaintenance(env, now + 60000);
  expect(groupSends().filter((r) => r.body.text.includes('Squash today!'))).toHaveLength(2);
  expect(requests.filter((r) => r.method === 'deleteMessage')).toHaveLength(2);
  expect(sql.prepare('SELECT reminder_sent FROM bookings').get().reminder_sent).toBe(0);
});

it('bounds retry batches without starving newer pending courts behind failures', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  for (let id = 1; id <= 101; id++) {
    sql.prepare(`INSERT INTO bookings (id,chat_id,court,starts_at,ends_at,reminder_at,
      pre_reminder_at,reminder_sent,pre_reminder_sent,created_at)
      VALUES (?,-123,'4',?,?,0,0,1,1,0)`).run(id, startsAt, startsAt + HOUR);
    sql.prepare(`INSERT INTO sent_messages (chat_id,message_id,delete_after,created_at,booking_id,reminder_head)
      VALUES (-123,?,?,0,?,'Squash today!')`).run(1000 + id, startsAt + HOUR, id);
  }
  const fetch = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    const body = JSON.parse(init.body);
    if (String(url).endsWith('/editMessageText') && body.message_id > 1000 && body.message_id <= 1100) {
      requests.push({ method: 'editMessageText', body });
      return json({ ok: false, error_code: 500, description: 'Internal Server Error' });
    }
    return fetch(url, init);
  }));
  await runMaintenance(env, now);
  expect(requests.filter((r) => r.method === 'editMessageText' && r.body.message_id > 1000)).toHaveLength(100);
  requests.length = 0;
  vi.setSystemTime(now + 1000);
  await runMaintenance(env, now + 1000);
  expect(requests.filter((r) => r.method === 'editMessageText' && r.body.message_id > 1000)
    .map((r) => r.body.message_id)).toEqual([1101]);
});

it('upgrades existing tracked reminders and makes subsequent roster mutations durable', () => {
  const old = new DatabaseSync(':memory:');
  try {
    old.exec(`CREATE TABLE bookings (id INTEGER PRIMARY KEY, reminder_sent INTEGER DEFAULT 0,
      pre_reminder_sent INTEGER DEFAULT 0, court TEXT DEFAULT '4', starts_at INTEGER DEFAULT 1,
      ends_at INTEGER DEFAULT 2);
      CREATE TABLE booking_players (booking_id INTEGER, user_id INTEGER, slug TEXT, name TEXT, heads INTEGER);
      CREATE TABLE sent_messages (id INTEGER PRIMARY KEY, booking_id INTEGER, reminder_head TEXT);
      CREATE TABLE maintenance_schedule (id INTEGER PRIMARY KEY, next_due INTEGER, revision INTEGER);
      INSERT INTO maintenance_schedule VALUES (1, 9999999999999, 0);
      INSERT INTO bookings (id) VALUES (1), (2);
      INSERT INTO sent_messages VALUES (1, 1, 'Squash today!'), (2, 2, 'Squash in 2 hours!');`);
    old.exec(readFileSync(new URL('../migrations/024-reminder-retries.sql', import.meta.url), 'utf8'));
    expect(old.prepare('SELECT reminder_sent FROM bookings WHERE id = 1').get().reminder_sent).toBe(1);
    expect(old.prepare('SELECT pre_reminder_sent FROM bookings WHERE id = 2').get().pre_reminder_sent).toBe(1);
    expect(old.prepare('SELECT reminder_sent FROM bookings WHERE id = 2').get().reminder_sent).toBe(1);
    expect(old.prepare('SELECT reminder_revision, reminder_synced_revision FROM sent_messages WHERE id = 1').get())
      .toEqual({ reminder_revision: 1, reminder_synced_revision: 0 });
    old.exec(`UPDATE maintenance_schedule SET next_due = 9999999999999;
      INSERT INTO booking_players VALUES (1, 6, 'u6', 'Mel', 1);`);
    expect(old.prepare('SELECT next_due FROM maintenance_schedule').get().next_due).toBe(0);
    expect(old.prepare('SELECT reminder_revision FROM sent_messages WHERE id = 1').get().reminder_revision).toBe(2);
  } finally { old.close(); }
});

it('still attempts replacement deletion when persisting retirement fails', async () => {
  bookCourt();
  const reminder = await sendReminder();
  sql.prepare('UPDATE bookings SET pre_reminder_sent = 0').run();
  sql.prepare('UPDATE booking_players SET pre_reminder_sent = 0').run();
  const prepare = env.DB.prepare;
  let failed = false;
  env.DB.prepare = (query) => {
    if (!failed && query.includes('UPDATE sent_messages SET delete_after = MIN')) {
      failed = true;
      throw new Error('retirement write unavailable');
    }
    return prepare(query);
  };
  vi.setSystemTime(startsAt - 2 * HOUR);
  await runMaintenance(env, startsAt - 2 * HOUR);
  expect(failed).toBe(true);
  expect(requests.some((r) => r.method === 'deleteMessage' && r.body.message_id === reminder.message_id)).toBe(true);
  expect(sql.prepare('SELECT * FROM sent_messages WHERE id = ?').get(reminder.id)).toBeUndefined();
});

it('keeps a successful edit pending when its database acknowledgement fails', async () => {
  bookCourt();
  const reminder = await sendReminder();
  sql.prepare("UPDATE booking_players SET name = 'Renamed Bob'").run();
  const prepare = env.DB.prepare;
  let failed = false;
  env.DB.prepare = (query) => {
    if (!failed && query.includes('UPDATE sent_messages SET reminder_synced_revision')) {
      failed = true;
      throw new Error('ack write unavailable');
    }
    return prepare(query);
  };
  await refreshReminders(env, 1);
  expect(failed).toBe(true);
  const pending = sql.prepare('SELECT * FROM sent_messages WHERE id = ?').get(reminder.id);
  expect(pending.reminder_revision).toBeGreaterThan(pending.reminder_synced_revision);
  expect(await nextMaintenanceDue(env, now + 60000)).toBe(now + 120000);
  requests.length = 0;
  vi.setSystemTime(now + 120000);
  await runMaintenance(env, now + 120000);
  expect(edits(reminder.message_id).at(-1).body.text).toContain('Renamed Bob');
  const synced = sql.prepare('SELECT * FROM sent_messages WHERE id = ?').get(reminder.id);
  expect(synced.reminder_synced_revision).toBe(synced.reminder_revision);
});

it('serializes reminder edits across independent Worker database wrappers', async () => {
  bookCourt();
  const reminder = await sendReminder();
  const other = { ...env, DB: d1(sql) };
  const fetch = globalThis.fetch;
  let enter, release, visible, count = 0;
  const entered = new Promise((resolve) => { enter = resolve; });
  const held = new Promise((resolve) => { release = resolve; });
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    const body = JSON.parse(init.body);
    if (String(url).endsWith('/editMessageText') && body.message_id === reminder.message_id) {
      if (++count === 1) { enter(); await held; }
      visible = body.text;
    }
    return fetch(url, init);
  }));
  const first = refreshReminders(env, 1);
  await entered;
  try {
    sql.prepare(`INSERT INTO booking_players (booking_id,chat_id,user_id,slug,name,created_at)
      VALUES (1,-123,6,'u6','Mel',?)`).run(now + 60000);
    await refreshReminders(other, 1);
    expect(count).toBe(1); // The second Worker never contacts Telegram under the lease.
  } finally { release(); }
  await first;
  const pending = sql.prepare('SELECT * FROM sent_messages WHERE id = ?').get(reminder.id);
  expect(pending.reminder_revision).toBeGreaterThan(pending.reminder_synced_revision);
  vi.setSystemTime(now + 120000);
  await runMaintenance(other, now + 120000);
  expect(visible).toContain('Mel');
  expect(count).toBe(2);
  const synced = sql.prepare('SELECT * FROM sent_messages WHERE id = ?').get(reminder.id);
  expect(synced.reminder_revision).toBe(synced.reminder_synced_revision);
});

it('schedules an abandoned redraw at its lease expiry and recovers it from another Worker', async () => {
  bookCourt();
  const reminder = await sendReminder();
  const prepare = env.DB.prepare;
  let failed = false;
  env.DB.prepare = (query) => {
    if (!failed && query.includes('SELECT * FROM booking_players')) {
      failed = true;
      throw new Error('Worker lost its roster read');
    }
    return prepare(query);
  };
  sql.prepare('UPDATE maintenance_schedule SET next_due = ?').run(startsAt);
  await refreshReminders(env, 1);
  expect(failed).toBe(true);
  const leased = sql.prepare('SELECT * FROM sent_messages WHERE id = ?').get(reminder.id);
  expect(leased.reminder_edit_until).toBe(now + 120000);
  expect(await nextMaintenanceDue(env, now + 61000)).toBe(now + 120000);
  const other = { ...env, DB: d1(sql) };
  requests.length = 0;
  vi.setSystemTime(now + 119000);
  await refreshReminders(other, 1);
  expect(edits(reminder.message_id)).toHaveLength(0);
  vi.setSystemTime(now + 120000);
  await runMaintenance(other, now + 120000);
  expect(edits(reminder.message_id)).toHaveLength(1);
  expect(sql.prepare('SELECT reminder_edit_until FROM sent_messages WHERE id = ?').get(reminder.id).reminder_edit_until).toBe(0);
});

it('keeps the two-hour reminder when a slower morning send completes afterwards', async () => {
  bookCourt();
  sql.prepare('UPDATE bookings SET pre_reminder_sent = 0').run();
  const twoHours = startsAt - 2 * HOUR;
  vi.setSystemTime(twoHours);
  const fetch = globalThis.fetch;
  let enter, release;
  const entered = new Promise((resolve) => { enter = resolve; });
  const held = new Promise((resolve) => { release = resolve; });
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    if (String(url).endsWith('/sendMessage') && JSON.parse(init.body).text.includes('Squash today!')) {
      enter(); await held;
    }
    return fetch(url, init);
  }));
  const first = runMaintenance(env, twoHours);
  await entered;
  let later;
  try {
    await runMaintenance({ ...env, DB: d1(sql) }, twoHours);
    later = sql.prepare('SELECT * FROM sent_messages WHERE booking_id = 1').get();
    expect(later.reminder_phase).toBe(2);
  } finally { release(); }
  await first;
  const rows = sql.prepare('SELECT * FROM sent_messages WHERE reminder_owner_id = 1').all();
  expect(rows.map((row) => row.message_id)).toEqual([later.message_id]);
  expect(sql.prepare('SELECT reminder_message_id FROM bookings').get().reminder_message_id).toBe(later.message_id);
  expect(requests.some((r) => r.method === 'deleteMessage' && r.body.message_id !== later.message_id)).toBe(true);
});

it('retires a moved court\'s old two-hour reminder when the new morning reminder posts', async () => {
  bookCourt();
  sql.prepare('UPDATE bookings SET reminder_sent = 1, pre_reminder_sent = 0').run();
  const twoHours = startsAt - 2 * HOUR;
  vi.setSystemTime(twoHours);
  await runMaintenance(env, twoHours);
  const old = sql.prepare('SELECT * FROM sent_messages WHERE booking_id = 1').get();
  expect(old.reminder_phase).toBe(2);
  const movedStart = startsAt + 3 * HOUR;
  await updateBooking(env, -123, 1, {
    court: '4', startsAt: movedStart, endsAt: movedStart + HOUR, reminderAt: twoHours + 1800000,
  }, null);
  expect(sql.prepare('SELECT booking_id FROM sent_messages WHERE id = ?').get(old.id).booking_id).toBeNull();
  requests.length = 0;
  vi.setSystemTime(twoHours + 1800000);
  await runMaintenance(env, twoHours + 1800000);
  const current = sql.prepare('SELECT * FROM sent_messages WHERE booking_id = 1').get();
  expect(current.reminder_phase).toBe(1);
  expect(current.reminder_key).not.toBe(old.reminder_key);
  expect(sql.prepare('SELECT reminder_message_id FROM bookings').get().reminder_message_id).toBe(current.message_id);
  expect(requests.some((r) => r.method === 'deleteMessage' && r.body.message_id === old.message_id)).toBe(true);
});

it('recovers a failed tracking transaction without resending or orphaning the final reminder', async () => {
  bookCourt();
  sql.prepare('UPDATE bookings SET reminder_sent = 1, pre_reminder_sent = 0').run();
  const batch = env.DB.batch;
  let failed = false;
  env.DB.batch = async (statements) => {
    if (!failed && statements.some((s) => s.query.includes('INSERT INTO sent_messages') && s.query.includes('reminder_head'))) {
      failed = true;
      throw new Error('transient tracking transaction failure');
    }
    return batch(statements);
  };
  const twoHours = startsAt - 2 * HOUR;
  vi.setSystemTime(twoHours);
  await runMaintenance(env, twoHours);
  expect(failed).toBe(true);
  const reminder = sql.prepare('SELECT * FROM sent_messages WHERE booking_id = 1').get();
  expect(reminder.reminder_phase).toBe(2);
  expect(groupSends().filter((r) => r.body.text.includes('Squash in 2 hours!'))).toHaveLength(1);
  sql.prepare("UPDATE booking_players SET name = 'Renamed Bob'").run();
  vi.setSystemTime(twoHours + 60000);
  await runMaintenance(env, twoHours + 60000);
  expect(requests.some((r) => r.method === 'editMessageText' && r.body.message_id === reminder.message_id
    && r.body.text.includes('Renamed Bob'))).toBe(true);
  vi.setSystemTime(startsAt + HOUR);
  await runMaintenance(env, startsAt + HOUR);
  expect(requests.some((r) => r.method === 'deleteMessage' && r.body.message_id === reminder.message_id)).toBe(true);
});

it('does not consume an empty shared court\'s reminder when its timezone read fails', async () => {
  bookCourt({ seated: false });
  env.DATA_CHAT_ID = '-444';
  sql.prepare('UPDATE bookings SET chat_id = -444').run();
  const prepare = env.DB.prepare;
  let failed = false;
  env.DB.prepare = (query) => {
    const statement = prepare(query);
    if (query !== 'SELECT tz FROM settings WHERE chat_id = ?') return statement;
    return { ...statement, bind: (...args) => {
      const bound = statement.bind(...args);
      return { ...bound, first: async () => {
        if (!failed && args[0] === -444) { failed = true; throw new Error('transient timezone failure'); }
        return bound.first();
      } };
    } };
  };
  await runMaintenance(env, now);
  expect(failed).toBe(true);
  expect(sql.prepare('SELECT reminder_sent FROM bookings').get().reminder_sent).toBe(0);
  vi.setSystemTime(now + 60000);
  await runMaintenance(env, now + 60000);
  expect(sql.prepare('SELECT reminder_sent FROM bookings').get().reminder_sent).toBe(1);
  expect(groupSends().filter((r) => r.body.text.includes('Squash today!'))).toHaveLength(1);
});

it('does not reselect a retired two-hour reminder when a court moves away and back', async () => {
  bookCourt();
  sql.prepare('UPDATE bookings SET reminder_sent = 1, pre_reminder_sent = 0').run();
  const twoHours = startsAt - 2 * HOUR;
  vi.setSystemTime(twoHours);
  await runMaintenance(env, twoHours);
  const old = sql.prepare('SELECT * FROM sent_messages WHERE booking_id = 1').get();
  await updateBooking(env, -123, 1, {
    court: '4', startsAt: startsAt + 3 * HOUR, endsAt: startsAt + 4 * HOUR,
    reminderAt: twoHours + 1800000,
  }, null);
  await updateBooking(env, -123, 1, {
    court: '4', startsAt, endsAt: startsAt + HOUR, reminderAt: twoHours + 900000,
  }, null);
  const fetch = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    if (String(url).endsWith('/deleteMessage') && JSON.parse(init.body).message_id === old.message_id) {
      return json({ ok: false, error_code: 500, description: 'Internal Server Error' });
    }
    return fetch(url, init);
  }));
  vi.setSystemTime(twoHours + 900000);
  await runMaintenance(env, twoHours + 900000);
  const current = sql.prepare('SELECT * FROM sent_messages WHERE booking_id = 1').get();
  expect(current.reminder_phase).toBe(1);
  expect(current.reminder_key).not.toBe(old.reminder_key);
  expect(sql.prepare('SELECT reminder_message_id FROM bookings').get().reminder_message_id).toBe(current.message_id);
  const retired = sql.prepare('SELECT * FROM sent_messages WHERE id = ?').get(old.id);
  expect(retired.booking_id).toBeNull();
  expect(retired.delete_after).toBeLessThanOrEqual(twoHours + 900000);
});

function failTrackingTransactions(count) {
  const batch = env.DB.batch;
  let failures = 0;
  env.DB.batch = async (statements) => {
    if (failures < count && statements.some((s) => s.query.includes('INSERT INTO sent_messages') && s.query.includes('reminder_head'))) {
      failures++;
      throw new Error('tracking database outage');
    }
    return batch(statements);
  };
  return () => failures;
}

it('compensates after all tracking retries fail, then sends one replacement on recovery', async () => {
  bookCourt();
  sql.prepare('UPDATE bookings SET reminder_sent = 1, pre_reminder_sent = 0').run();
  const failed = failTrackingTransactions(3);
  const due = startsAt - 2 * HOUR;
  vi.setSystemTime(due);
  const first = await runMaintenance(env, due);
  expect(failed()).toBe(3);
  expect(first.ok).toBe(false);
  const deleted = requests.filter((r) => r.method === 'deleteMessage');
  expect(deleted).toHaveLength(1);
  expect(sql.prepare('SELECT pre_reminder_sent FROM bookings').get().pre_reminder_sent).toBe(0);
  expect(sql.prepare('SELECT pre_reminder_sent FROM booking_players').get().pre_reminder_sent).toBe(0);
  vi.setSystemTime(due + 60000);
  const second = await runMaintenance(env, due + 60000);
  expect(second.ok).toBe(true);
  const live = sql.prepare('SELECT * FROM sent_messages WHERE booking_id = 1').all();
  expect(live).toHaveLength(1);
  expect(live[0].message_id).not.toBe(deleted[0].body.message_id);
  expect(live[0].reminder_phase).toBe(2);
  expect(groupSends().filter((r) => r.body.text.includes('Squash in 2 hours!'))).toHaveLength(2);
});

it.each(['Forbidden: bot cannot delete messages', "Bad Request: message can't be deleted", 'TimeoutError'])
('persists the existing id after compensation is unconfirmed: %s', async (description) => {
  bookCourt();
  sql.prepare('UPDATE bookings SET reminder_sent = 1, pre_reminder_sent = 0').run();
  failTrackingTransactions(3);
  const fetch = globalThis.fetch;
  let deleted;
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    if (String(url).endsWith('/deleteMessage')) {
      deleted = JSON.parse(init.body).message_id;
      return json({ ok: false, error_code: 403, description });
    }
    return fetch(url, init);
  }));
  const due = startsAt - 2 * HOUR;
  vi.setSystemTime(due);
  const result = await runMaintenance(env, due);
  expect(result.ok).toBe(true);
  const tracked = sql.prepare('SELECT * FROM sent_messages WHERE booking_id = 1').get();
  expect(tracked.message_id).toBe(deleted);
  expect(sql.prepare('SELECT pre_reminder_sent FROM bookings').get().pre_reminder_sent).toBe(1);
  vi.setSystemTime(due + 60000);
  await runMaintenance(env, due + 60000);
  expect(groupSends().filter((r) => r.body.text.includes('Squash in 2 hours!'))).toHaveLength(1);
});

it('reports an untracked id without rearming when both persistence attempts and deletion fail', async () => {
  bookCourt();
  sql.prepare('UPDATE bookings SET reminder_sent = 1, pre_reminder_sent = 0').run();
  failTrackingTransactions(6);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const fetch = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (url, init) => String(url).endsWith('/deleteMessage')
    ? json({ ok: false, error_code: 500, description: 'Internal Server Error' }) : fetch(url, init)));
  const due = startsAt - 2 * HOUR;
  vi.setSystemTime(due);
  const result = await runMaintenance(env, due);
  expect(result.ok).toBe(false);
  expect(result.failures.join(';')).toContain('two-hour reminders');
  expect(sql.prepare('SELECT pre_reminder_sent FROM bookings').get().pre_reminder_sent).toBe(1);
  expect(log.mock.calls.flat().some((line) => /UNTRACKED reminder -123\/\d+ booking 1/.test(String(line)))).toBe(true);
});

it.each([false, true])('does not consume a moved schedule from a stale sweep (empty=%s)', async (empty) => {
  bookCourt({ seated: !empty });
  const prepare = env.DB.prepare;
  let moved = false;
  env.DB.prepare = (query) => {
    const statement = prepare(query);
    const snapshotQuery = empty ? query.includes('SELECT * FROM bookings AS b')
      : query.includes('SELECT p.id AS player_row_id');
    if (!snapshotQuery) return statement;
    return { ...statement, bind: (...args) => {
      const bound = statement.bind(...args);
      return { ...bound, all: async () => {
        const snapshot = await bound.all();
        if (!moved && snapshot.results.length) {
          moved = true;
          await updateBooking(env, -123, 1, {
            court: '4', startsAt: startsAt + 86400000, endsAt: startsAt + HOUR + 86400000,
            reminderAt: now + 86400000,
          }, null);
        }
        return snapshot;
      } };
    } };
  };
  await runMaintenance(env, now);
  expect(moved).toBe(true);
  expect(sql.prepare('SELECT reminder_sent FROM bookings').get().reminder_sent).toBe(0);
  if (!empty) expect(sql.prepare('SELECT reminder_sent FROM booking_players').get().reminder_sent).toBe(0);
  expect(groupSends().filter((r) => r.body.text.includes('Squash today!'))).toHaveLength(0);
  vi.setSystemTime(now + 86400000);
  await runMaintenance(env, now + 86400000);
  expect(groupSends().filter((r) => r.body.text.includes('Squash today!'))).toHaveLength(1);
});

it('does not release a moved generation after an old send fails', async () => {
  bookCourt();
  const fetch = globalThis.fetch;
  let moved = false;
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    if (!moved && String(url).endsWith('/sendMessage') && JSON.parse(init.body).text.includes('Squash today!')) {
      moved = true;
      await updateBooking(env, -123, 1, {
        court: '4', startsAt: startsAt + 86400000, endsAt: startsAt + HOUR + 86400000,
        reminderAt: now - 1000,
      }, null);
      return json({ ok: false, error_code: 500, description: 'Internal Server Error' });
    }
    return fetch(url, init);
  }));
  await runMaintenance(env, now);
  expect(moved).toBe(true);
  expect(sql.prepare('SELECT reminder_sent FROM bookings').get().reminder_sent).toBe(1);
  expect(sql.prepare('SELECT reminder_sent FROM booking_players').get().reminder_sent).toBe(1);
});

it('rejects a stale claim after moving away and rearming identical court times', async () => {
  bookCourt();
  const prepare = env.DB.prepare;
  let moved = false;
  env.DB.prepare = (query) => {
    const statement = prepare(query);
    if (!query.includes('SELECT p.id AS player_row_id')) return statement;
    return { ...statement, bind: (...args) => {
      const bound = statement.bind(...args);
      return { ...bound, all: async () => {
        const snapshot = await bound.all();
        if (!moved && snapshot.results.length) {
          moved = true;
          sql.prepare("UPDATE bookings SET court = '5'").run();
          sql.prepare("UPDATE bookings SET court = '4', reminder_sent = 0").run();
        }
        return snapshot;
      } };
    } };
  };
  await runMaintenance(env, now);
  expect(moved).toBe(true);
  expect(sql.prepare('SELECT reminder_generation,reminder_sent FROM bookings').get())
    .toEqual({ reminder_generation: 2, reminder_sent: 0 });
  expect(sql.prepare('SELECT reminder_sent FROM booking_players').get().reminder_sent).toBe(0);
  await runMaintenance(env, now + 60000);
  expect(sql.prepare('SELECT reminder_sent FROM bookings').get().reminder_sent).toBe(1);
});

it('supersedes a compensated morning send when both reminder windows are due', async () => {
  bookCourt();
  sql.prepare('UPDATE bookings SET pre_reminder_sent = 0').run();
  failTrackingTransactions(3);
  const due = startsAt - 2 * HOUR;
  vi.setSystemTime(due);
  await runMaintenance(env, due);
  const tracked = sql.prepare('SELECT * FROM sent_messages WHERE booking_id = 1').all();
  expect(tracked).toHaveLength(1);
  expect(tracked[0].reminder_phase).toBe(2);
  expect(sql.prepare('SELECT reminder_sent,pre_reminder_sent FROM bookings').get())
    .toEqual({ reminder_sent: 1, pre_reminder_sent: 1 });
  expect(sql.prepare('SELECT reminder_sent FROM booking_players').get().reminder_sent).toBe(1);
  requests.length = 0;
  vi.setSystemTime(due + 60000);
  await runMaintenance(env, due + 60000);
  expect(groupSends().filter((r) => /Squash (today|in 2)/.test(r.body.text))).toHaveLength(0);
});

it.each(['active','moved','cancelled','expired','database outage'])(
  'recovers a known message after exhausted tracking without resending (%s)', async scenario => {
    bookCourt();
    const jobs = [];
    env.REMINDER_RECOVERY = { send: async body => jobs.push(structuredClone(body)) };
    const failed = failTrackingTransactions(6);
    const original = globalThis.fetch;
    vi.stubGlobal('fetch', async (url, init) => String(url).endsWith('/deleteMessage')
      ? json({ ok: false, error_code: 500, description: 'unconfirmed' }) : original(url, init));
    await runMaintenance(env, now);
    expect(failed()).toBe(6);
    expect(jobs).toHaveLength(1);
    const job = jobs[0];
    expect(job).toMatchObject({ type: 'track', chatId: -123, phase: 1 });
    const count = () => groupSends().filter(r => r.body.text.includes('Squash today!')).length;
    expect(count()).toBe(1);
    vi.stubGlobal('fetch', original);
    if (scenario === 'moved') sql.exec("UPDATE bookings SET court = '7' WHERE id = 1");
    if (scenario === 'cancelled') sql.exec('DELETE FROM bookings WHERE id = 1');
    if (scenario === 'expired') vi.setSystemTime(job.expiry + 1);
    if (scenario === 'database outage') {
      const batch = env.DB.batch;
      env.DB.batch = async () => { throw new Error('outage'); };
      await expect(consumeReminderRecovery(env, job)).rejects.toThrow();
      env.DB.batch = batch;
    }
    await consumeReminderRecovery(env, job);
    await consumeReminderRecovery(env, job);
    expect(count()).toBe(1);
    const live = sql.prepare('SELECT * FROM sent_messages WHERE booking_id = 1 AND message_id = ?').all(job.messageId);
    if (scenario === 'active' || scenario === 'database outage') {
      expect(live).toHaveLength(1);
      expect(sql.prepare('SELECT reminder_message_id FROM bookings').get().reminder_message_id).toBe(job.messageId);
    } else {
      expect(live).toHaveLength(0);
      expect(requests.some(r => r.method === 'deleteMessage' && r.body.message_id === job.messageId)).toBe(true);
    }
  });

it('never edits a removed group or a different data scope with the current roster', async () => {
  bookCourt();
  await sendReminder();
  const id = sql.prepare('SELECT reminder_message_id FROM bookings WHERE id=1').get().reminder_message_id;
  requests.length = 0;
  env.DATA_CHAT_ID = '-123';
  sql.exec('UPDATE sent_messages SET chat_id=-456 WHERE reminder_head IS NOT NULL');
  await refreshReminders(env, 1);
  expect(edits(id)).toHaveLength(0);
  delete env.DATA_CHAT_ID;
  env.ALLOWED_CHATS = '-123,-456';
  await refreshReminders(env, 1);
  expect(edits(id)).toHaveLength(0);
  env.DATA_CHAT_ID = '-123';
  await refreshReminders(env, 1);
  expect(edits(id)).toHaveLength(1);
});

it('ignores dirty reminders in storage-only groups when scheduling the next sweep', async () => {
  bookCourt();
  await sendReminder();
  env.DATA_CHAT_ID = '-123';
  env.ALLOWED_CHATS = '-456';
  sql.exec('UPDATE sent_messages SET reminder_revision=reminder_synced_revision+1 WHERE reminder_head IS NOT NULL');
  const before = await nextMaintenanceDue(env, Date.now());
  sql.exec('UPDATE sent_messages SET reminder_synced_revision=reminder_revision WHERE reminder_head IS NOT NULL');
  expect(await nextMaintenanceDue(env, Date.now())).toBe(before);
});
