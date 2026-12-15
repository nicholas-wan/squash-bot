import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { refreshReminders, runMaintenance } from '../src/bookings.js';
import { nextMaintenanceDue } from '../src/maintenance-schedule.js';
import { d1, schemaDb } from './d1.js';

const now = Date.UTC(2026, 8, 10, 2);
const HOUR = 3600000;
let sql, env, visible, editCount;
const response = (result = true) => new Response(JSON.stringify({ ok: true, result }));

beforeEach(() => {
  vi.useFakeTimers({ now, toFake: ['Date'] });
  sql = schemaDb();
  env = { BOT_TOKEN: '42:test', ALLOWED_CHATS: '-123', DB: d1(sql) };
  visible = '';
  editCount = 0;
  sql.prepare(`INSERT INTO bookings (id,chat_id,court,starts_at,ends_at,reminder_at,
    pre_reminder_at,reminder_sent,pre_reminder_sent,created_at)
    VALUES (1,-123,'4',?,?,?,?,1,1,?)`).run(now + 3 * HOUR, now + 4 * HOUR, now - HOUR, now + HOUR, now - 2 * HOUR);
  sql.prepare(`INSERT INTO booking_players (booking_id,chat_id,user_id,slug,name,created_at)
    VALUES (1,-123,5,'u5','Bob',?)`).run(now - 2 * HOUR);
  sql.prepare(`INSERT INTO sent_messages (chat_id,message_id,delete_after,created_at,booking_id,reminder_head)
    VALUES (-123,100,?,?,1,'Squash today!')`).run(now + 4 * HOUR, now);
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    const method = String(url).split('/').at(-1);
    const body = JSON.parse(init.body);
    if (method === 'editMessageText' && body.message_id === 100) { editCount++; visible = body.text; }
    return response(method === 'sendMessage' ? { message_id: 1000 + editCount } : true);
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  sql.close();
});

it('renews after slow D1 reads so a bounded old HTTP request cannot outlive its lease', async () => {
  const prepare = env.DB.prepare;
  env.DB.prepare = (query) => {
    const statement = prepare(query);
    return { ...statement, bind: (...args) => {
      const bound = statement.bind(...args);
      if (query.startsWith('UPDATE sent_messages SET reminder_edit_token = ?')) return {
        ...bound, run: async () => { const result = await bound.run(); vi.setSystemTime(now + 25000); return result; },
      };
      if (query.startsWith('SELECT * FROM sent_messages WHERE id')) return {
        ...bound, first: async () => { const result = await bound.first(); vi.setSystemTime(now + 45000); return result; },
      };
      if (query.startsWith('SELECT * FROM booking_players WHERE booking_id')) return {
        ...bound, all: async () => { const result = await bound.all(); vi.setSystemTime(now + 50000); return result; },
      };
      return bound;
    } };
  };
  const fetch = globalThis.fetch;
  let enter, release;
  const entered = new Promise((resolve) => { enter = resolve; });
  const held = new Promise((resolve) => { release = resolve; });
  let first = true;
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    if (first && String(url).endsWith('/editMessageText') && JSON.parse(init.body).message_id === 100) {
      first = false;
      expect(Date.now()).toBe(now + 50000);
      enter(); await held;
    }
    return fetch(url, init);
  }));
  const older = refreshReminders(env, 1);
  await entered;
  const other = { ...env, DB: d1(sql) };
  try {
    expect(sql.prepare('SELECT reminder_edit_until FROM sent_messages WHERE message_id = 100').get().reminder_edit_until)
      .toBe(now + 110000);
    sql.prepare(`INSERT INTO booking_players (booking_id,chat_id,user_id,slug,name,created_at)
      VALUES (1,-123,6,'u6','Mel',?)`).run(now + 60000);
    vi.setSystemTime(now + 61000);
    await refreshReminders(other, 1);
    expect(editCount).toBe(0); // Its request is blocked while the first HTTP call remains in flight.
    vi.setSystemTime(now + 64000); // The old HTTP took only 14 seconds.
  } finally { release(); }
  await older;
  const pending = sql.prepare('SELECT * FROM sent_messages WHERE message_id = 100').get();
  expect(pending.reminder_revision).toBeGreaterThan(pending.reminder_synced_revision);
  vi.setSystemTime(now + 120000);
  await runMaintenance(other, now + 120000);
  expect(visible).toContain('Mel');
  expect(editCount).toBe(2);
  const synced = sql.prepare('SELECT * FROM sent_messages WHERE message_id = 100').get();
  expect(synced.reminder_revision).toBe(synced.reminder_synced_revision);
});

it('skips the HTTP side effect when the lease renewal response leaves less than the request budget', async () => {
  const prepare = env.DB.prepare;
  env.DB.prepare = (query) => {
    const statement = prepare(query);
    if (!query.startsWith('UPDATE sent_messages SET reminder_edit_until = ?')) return statement;
    return { ...statement, bind: (...args) => {
      const bound = statement.bind(...args);
      return { ...bound, run: async () => {
        const result = await bound.run(); vi.setSystemTime(now + 50000); return result;
      } };
    } };
  };
  await refreshReminders(env, 1);
  expect(editCount).toBe(0);
  expect(await nextMaintenanceDue(env, now + 50000)).toBe(now + 60000);
  vi.setSystemTime(now + 61000);
  await refreshReminders({ ...env, DB: d1(sql) }, 1);
  expect(editCount).toBe(1);
});

it.each([true, false])('invalidates a lost-token completion only while its message remains linked (linked=%s)', async (linked) => {
  const fetch = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    if (String(url).endsWith('/editMessageText') && JSON.parse(init.body).message_id === 100) {
      // Model another owner having finished before this request's late response.
      sql.prepare(`UPDATE sent_messages SET reminder_edit_token = NULL, reminder_edit_until = 0,
        reminder_revision = 2, reminder_synced_revision = 2, booking_id = ? WHERE message_id = 100`)
        .run(linked ? 1 : null);
    }
    return fetch(url, init);
  }));
  await refreshReminders(env, 1);
  const row = sql.prepare('SELECT * FROM sent_messages WHERE message_id = 100').get();
  expect(row.reminder_synced_revision).toBe(2);
  expect(row.reminder_revision).toBe(linked ? 3 : 2);
});

it('keeps a lost-token error completion pending rather than acknowledging the newer owner', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    if (String(url).endsWith('/editMessageText') && JSON.parse(init.body).message_id === 100) {
      sql.prepare(`UPDATE sent_messages SET reminder_edit_token = NULL, reminder_edit_until = 0,
        reminder_revision = 2, reminder_synced_revision = 2 WHERE message_id = 100`).run();
      return new Response(JSON.stringify({ ok: false, error_code: 500, description: 'Internal Server Error' }));
    }
    return response();
  }));
  await refreshReminders(env, 1);
  const row = sql.prepare('SELECT * FROM sent_messages WHERE message_id = 100').get();
  expect(row.reminder_revision).toBe(3);
  expect(row.reminder_synced_revision).toBe(2);
  expect(row.reminder_retry_at).toBe(0);
});

// A reminder somebody deleted in the group can never be edited again. Retrying
// it every minute kept maintenance from skipping idle minutes until the court
// ended, which after an evening-before reminder is most of a day.
it.each(['Bad Request: message to edit not found', "Bad Request: message can't be edited"])(
  'stops retrying a reminder Telegram will never edit (%s)', async (description) => {
    let attempts = 0;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (String(url).endsWith('/editMessageText') && JSON.parse(init.body).message_id === 100) {
        attempts++;
        return new Response(JSON.stringify({ ok: false, error_code: 400, description }));
      }
      return response();
    }));
    await refreshReminders(env, 1);
    const row = sql.prepare('SELECT * FROM sent_messages WHERE message_id = 100').get();
    expect(attempts).toBe(1);
    expect(row.reminder_retry_at).toBe(0);
    expect(row.reminder_synced_revision).toBe(row.reminder_revision);
    expect(row.reminder_edit_token).toBeNull();
    // Nothing is left for the every-minute pass to retry.
    vi.setSystemTime(now + 61000);
    await runMaintenance({ ...env, DB: d1(sql) }, now + 61000);
    expect(attempts).toBe(1);
  });
