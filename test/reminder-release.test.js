import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runMaintenance } from '../src/bookings.js';
import { d1, schemaDb } from './d1.js';

const HOUR = 3600000;
const now = Date.UTC(2026, 8, 10, 9);
let sql, env, requests, nextId;
const response = (body) => new Response(JSON.stringify(body));

beforeEach(() => {
  vi.useFakeTimers({ now, toFake: ['Date'] });
  sql = schemaDb();
  env = { BOT_TOKEN: '42:test', ALLOWED_CHATS: '-123', DB: d1(sql) };
  requests = [];
  nextId = 500;
  sql.prepare(`INSERT INTO bookings (id,chat_id,court,starts_at,ends_at,reminder_at,
    pre_reminder_at,created_at) VALUES (1,-123,'4',?,?,?,?,?)`)
    .run(now + HOUR, now + 2 * HOUR, now - 7 * HOUR, now - HOUR, now - 24 * HOUR);
  sql.prepare(`INSERT INTO booking_players (booking_id,chat_id,user_id,slug,name,created_at)
    VALUES (1,-123,5,'u5','Bob',?)`).run(now - 24 * HOUR);
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    const method = String(url).split('/').at(-1);
    const body = JSON.parse(init.body);
    requests.push({ method, body });
    return response({ ok: true, result: method === 'sendMessage' ? { message_id: ++nextId } : true });
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  sql.close();
});

it.each([true, false])('preserves two-hour supersession after a concurrent morning send fails (batch=%s)', async (batch) => {
  if (!batch) delete env.DB.batch;
  const fetch = globalThis.fetch;
  let enter, release;
  const entered = new Promise((resolve) => { enter = resolve; });
  const held = new Promise((resolve) => { release = resolve; });
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    const body = JSON.parse(init.body);
    if (String(url).endsWith('/sendMessage') && body.text.includes('Squash today!')) {
      enter(); await held;
      return response({ ok: false, error_code: 500, description: 'Internal Server Error' });
    }
    return fetch(url, init);
  }));
  const morning = runMaintenance(env, now);
  await entered;
  try {
    await runMaintenance({ ...env, DB: d1(sql) }, now);
    const later = sql.prepare('SELECT * FROM sent_messages WHERE booking_id = 1').get();
    expect(later.reminder_phase).toBe(2);
  } finally { release(); }
  await morning;
  expect(sql.prepare('SELECT reminder_sent,pre_reminder_sent FROM bookings').get())
    .toEqual({ reminder_sent: 1, pre_reminder_sent: 1 });
  expect(sql.prepare('SELECT reminder_sent FROM booking_players').get().reminder_sent).toBe(1);
  requests.length = 0;
  vi.setSystemTime(now + 60000);
  await runMaintenance(env, now + 60000);
  expect(requests.filter((r) => r.method === 'sendMessage' && /Squash (today|in 2)/.test(r.body.text)))
    .toHaveLength(0);
});

it('releases an ordinary failed morning send even when the pre-reminder flag was creation-spent', async () => {
  sql.prepare('UPDATE bookings SET pre_reminder_sent = 1').run();
  sql.prepare('UPDATE booking_players SET pre_reminder_sent = 1').run();
  const fetch = globalThis.fetch;
  let fail = true;
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    if (fail && String(url).endsWith('/sendMessage') && JSON.parse(init.body).text.includes('Squash today!')) {
      return response({ ok: false, error_code: 500, description: 'Internal Server Error' });
    }
    return fetch(url, init);
  }));
  await runMaintenance(env, now);
  expect(sql.prepare('SELECT reminder_sent FROM bookings').get().reminder_sent).toBe(0);
  expect(sql.prepare('SELECT reminder_sent FROM booking_players').get().reminder_sent).toBe(0);
  fail = false;
  vi.setSystemTime(now + 60000);
  await runMaintenance(env, now + 60000);
  expect(sql.prepare('SELECT reminder_sent FROM bookings').get().reminder_sent).toBe(1);
  expect(sql.prepare('SELECT reminder_phase FROM sent_messages WHERE booking_id = 1').get().reminder_phase).toBe(1);
});

it('retries a transient release transaction failure after a definite Telegram failure', async () => {
  sql.prepare('UPDATE bookings SET pre_reminder_sent = 1').run();
  const batch = env.DB.batch;
  let releases = 0;
  env.DB.batch = async (statements) => {
    if (statements[0].query.startsWith('UPDATE bookings SET reminder_sent = 0') && ++releases === 1) {
      throw new Error('transient release outage');
    }
    return batch(statements);
  };
  const fetch = globalThis.fetch;
  let sends = 0;
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    if (String(url).endsWith('/sendMessage') && JSON.parse(init.body).text.includes('Squash today!') && ++sends === 1) {
      return response({ ok: false, error_code: 500, description: 'Internal Server Error' });
    }
    return fetch(url, init);
  }));
  expect((await runMaintenance(env, now)).ok).toBe(false);
  expect(releases).toBe(2);
  expect(sql.prepare('SELECT reminder_sent FROM bookings').get().reminder_sent).toBe(0);
  expect(sql.prepare('SELECT reminder_sent FROM booking_players').get().reminder_sent).toBe(0);
  vi.setSystemTime(now + 60000);
  expect((await runMaintenance(env, now + 60000)).ok).toBe(true);
  expect(sends).toBe(2);
  expect(sql.prepare('SELECT COUNT(*) AS n FROM sent_messages WHERE booking_id = 1').get().n).toBe(1);
});

it('reports and logs an exhausted release recovery without pretending the send succeeded', async () => {
  sql.prepare('UPDATE bookings SET pre_reminder_sent = 1').run();
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const batch = env.DB.batch;
  let releases = 0;
  env.DB.batch = async (statements) => {
    if (statements[0].query.startsWith('UPDATE bookings SET reminder_sent = 0')) {
      releases++;
      throw new Error('persistent release outage');
    }
    return batch(statements);
  };
  const fetch = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (url, init) => String(url).endsWith('/sendMessage')
    && JSON.parse(init.body).text.includes('Squash today!')
    ? response({ ok: false, error_code: 500, description: 'Internal Server Error' }) : fetch(url, init)));
  const result = await runMaintenance(env, now);
  expect(result.ok).toBe(false);
  expect(result.failures.join(';')).toContain('day reminders');
  expect(releases).toBe(3);
  expect(log.mock.calls.flat().some((line) => /Reminder release reminder booking 1 generation 0 attempt 3 failed/.test(String(line)))).toBe(true);
});
