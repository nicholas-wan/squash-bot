import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { consumeReminderRecovery, runMaintenance } from '../src/bookings.js';
import { leaveBooking } from '../src/players.js';
import { undoOwnSlot } from '../src/slot-undo.js';
import { d1, schemaDb } from './d1.js';

const now = Date.UTC(2026, 8, 10, 2);
const HOUR = 3600000;
let sql, env, base, jobs, requests, nextId;
const response = (body) => new Response(JSON.stringify(body));
const reminders = () => requests.filter((r) => r.method === 'sendMessage' && r.body.text.includes('Squash today!'));

beforeEach(() => {
  vi.useFakeTimers({ now, toFake: ['Date'] });
  sql = schemaDb();
  base = d1(sql);
  jobs = [];
  requests = [];
  nextId = 500;
  env = { DB: { ...base }, BOT_TOKEN: '42:test', ALLOWED_CHATS: '-123',
    REMINDER_RECOVERY: { send: vi.fn(async (body) => { jobs.push(structuredClone(body)); }) } };
  sql.prepare(`INSERT INTO bookings (id,chat_id,court,starts_at,ends_at,reminder_at,
    pre_reminder_at,pre_reminder_sent,created_at) VALUES (1,-123,'4',?,?,?,?,1,?)`)
    .run(now + 9 * HOUR, now + 10 * HOUR, now - 60000, now + 7 * HOUR, now - 2 * HOUR);
  sql.prepare(`INSERT INTO booking_players (booking_id,chat_id,user_id,slug,name,created_at)
    VALUES (1,-123,5,'u5','Bob',?)`).run(now - 2 * HOUR);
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

it('resolves a committed claim after its response is lost and sends only once', async () => {
  let lost = false;
  env.DB.batch = async (statements) => {
    const result = await base.batch(statements);
    if (!lost && statements[0].query.startsWith('UPDATE bookings SET reminder_sent = 1')) {
      lost = true;
      throw new Error('claim response lost after commit');
    }
    return result;
  };
  expect((await runMaintenance(env, now)).ok).toBe(true);
  expect(lost).toBe(true);
  expect(reminders()).toHaveLength(1);
  expect(jobs).toHaveLength(0);
  vi.setSystemTime(now + 60000);
  await runMaintenance(env, now + 60000);
  expect(reminders()).toHaveLength(1);
});

it('durably releases an unresolved committed claim after D1 recovers', async () => {
  let lost = false;
  env.DB.batch = async (statements) => {
    const result = await base.batch(statements);
    if (!lost && statements[0].query.startsWith('UPDATE bookings SET reminder_sent = 1')) {
      lost = true;
      throw new Error('claim response lost after commit');
    }
    return result;
  };
  env.DB.prepare = (query) => {
    if (query.startsWith('SELECT reminder_sent AS spent')) throw new Error('ownership read unavailable');
    return base.prepare(query);
  };
  expect((await runMaintenance(env, now)).ok).toBe(false);
  expect(reminders()).toHaveLength(0);
  expect(jobs).toHaveLength(1);
  const job = jobs[0];
  expect(job.claimToken).toBe(sql.prepare('SELECT reminder_claim_token FROM bookings').get().reminder_claim_token);
  expect(JSON.stringify(job)).not.toContain('Bob');
  env.DB = base;
  await consumeReminderRecovery(env, job);
  expect(sql.prepare('SELECT reminder_sent,reminder_claim_token FROM bookings').get())
    .toEqual({ reminder_sent: 0, reminder_claim_token: null });
  expect(sql.prepare('SELECT reminder_sent FROM booking_players').get().reminder_sent).toBe(0);
  vi.setSystemTime(now + 60000);
  await runMaintenance(env, now + 60000);
  expect(reminders()).toHaveLength(1);
  const newToken = sql.prepare('SELECT reminder_claim_token FROM bookings').get().reminder_claim_token;
  expect(newToken).not.toBe(job.claimToken);
  await consumeReminderRecovery(env, job);
  expect(sql.prepare('SELECT reminder_sent,reminder_claim_token FROM bookings').get())
    .toEqual({ reminder_sent: 1, reminder_claim_token: newToken });
  expect(sql.prepare('SELECT reminder_sent FROM booking_players').get().reminder_sent).toBe(1);
});

it('recovers a definite rejection whose three immediate release transactions all fail', async () => {
  const fetch = globalThis.fetch;
  let failedSend = false;
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    if (!failedSend && String(url).endsWith('/sendMessage') && JSON.parse(init.body).text.includes('Squash today!')) {
      failedSend = true;
      return response({ ok: false, error_code: 500, description: 'Internal Server Error' });
    }
    return fetch(url, init);
  }));
  let failedReleases = 0;
  env.DB.batch = async (statements) => {
    if (failedReleases < 3 && statements[0].query.startsWith('UPDATE bookings SET reminder_sent = 0')) {
      failedReleases++;
      throw new Error('D1 release outage');
    }
    return base.batch(statements);
  };
  expect((await runMaintenance(env, now)).ok).toBe(false);
  expect(failedReleases).toBe(3);
  expect(jobs).toHaveLength(1);
  expect(sql.prepare('SELECT reminder_sent FROM bookings').get().reminder_sent).toBe(1);
  // The external job survives independently of the D1 outage and original invocation.
  const recovered = { ...env, DB: base };
  await consumeReminderRecovery(recovered, jobs[0]);
  expect(sql.prepare('SELECT reminder_sent FROM bookings').get().reminder_sent).toBe(0);
  vi.setSystemTime(now + 60000);
  await runMaintenance(recovered, now + 60000);
  expect(reminders()).toHaveLength(1);
  await consumeReminderRecovery(recovered, jobs[0]);
  expect(sql.prepare('SELECT reminder_sent FROM bookings').get().reminder_sent).toBe(1);
});

it('throws for retryable consumer database errors and accepts the retained job after recovery', async () => {
  let failedSend = false;
  const fetch = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    if (!failedSend && String(url).endsWith('/sendMessage') && JSON.parse(init.body).text.includes('Squash today!')) {
      failedSend = true;
      return response({ ok: false, error_code: 500, description: 'Internal Server Error' });
    }
    return fetch(url, init);
  }));
  await runMaintenance(env, now);
  expect(jobs).toHaveLength(1);
  const bad = { ...env, DB: { ...base, batch: async () => { throw new Error('consumer DB unavailable'); } } };
  await expect(consumeReminderRecovery(bad, jobs[0])).rejects.toThrow('consumer DB unavailable');
  await expect(consumeReminderRecovery(env, jobs[0])).resolves.toBeUndefined();
});

it('does not enqueue releases for sends whose delivery is uncertain', async () => {
  const fetch = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    if (String(url).endsWith('/sendMessage') && JSON.parse(init.body).text.includes('Squash today!')) {
      const error = new Error('HTTP answer lost'); error.name = 'TimeoutError'; throw error;
    }
    return fetch(url, init);
  }));
  await runMaintenance(env, now);
  expect(jobs).toHaveLength(0);
  expect(sql.prepare('SELECT reminder_sent FROM bookings').get().reminder_sent).toBe(1);
});

it('ignores invalid or foreign-chat recovery bodies without database access', async () => {
  const inaccessible = { ...env, DB: { prepare: () => { throw new Error('must not access DB'); } } };
  await expect(consumeReminderRecovery(inaccessible, { type: 'release', column: 'other', claimToken: 'x' })).resolves.toBeUndefined();
  await expect(consumeReminderRecovery(inaccessible, {
    type: 'release', column: 'reminder', claimToken: 'x',
    booking: { id: 1, chat_id: -999, court: '4', starts_at: now, ends_at: now + HOUR,
      reminder_at: now, pre_reminder_at: now, reminder_generation: 0 },
  })).resolves.toBeUndefined();
});

it('does not release a durable two-hour supersession from a queued morning failure', async () => {
  sql.prepare('UPDATE bookings SET pre_reminder_sent = 0, pre_reminder_at = ?').run(now - 1000);
  const fetch = globalThis.fetch;
  let enter, release;
  const entered = new Promise((resolve) => { enter = resolve; });
  const held = new Promise((resolve) => { release = resolve; });
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    if (String(url).endsWith('/sendMessage') && JSON.parse(init.body).text.includes('Squash today!')) {
      enter(); await held;
      return response({ ok: false, error_code: 500, description: 'Internal Server Error' });
    }
    return fetch(url, init);
  }));
  const first = runMaintenance(env, now);
  await entered;
  try { await runMaintenance({ ...env, DB: base }, now); }
  finally { release(); }
  await first;
  expect(jobs).toHaveLength(1);
  await consumeReminderRecovery(env, jobs[0]);
  expect(sql.prepare('SELECT reminder_sent,pre_reminder_sent FROM bookings').get())
    .toEqual({ reminder_sent: 1, pre_reminder_sent: 1 });
  expect(sql.prepare('SELECT reminder_sent FROM booking_players').get().reminder_sent).toBe(1);
});

it('does not enqueue or send when readback proves the failed claim never committed', async () => {
  let failed = false;
  env.DB.batch = async (statements) => {
    if (!failed && statements[0].query.startsWith('UPDATE bookings SET reminder_sent = 1')) {
      failed = true;
      throw new Error('claim rolled back');
    }
    return base.batch(statements);
  };
  await runMaintenance(env, now);
  expect(failed).toBe(true);
  expect(reminders()).toHaveLength(0);
  expect(jobs).toHaveLength(0);
  expect(sql.prepare('SELECT reminder_sent FROM bookings').get().reminder_sent).toBe(0);
  vi.setSystemTime(now + 60000);
  await runMaintenance(env, now + 60000);
  expect(reminders()).toHaveLength(1);
});

it('uses the roster at claim time for the first public notification', async () => {
  const batch = env.DB.batch;
  let changed = false;
  env.DB.batch = async statements => {
    if (!changed && statements[0].query.startsWith('UPDATE bookings SET reminder_sent = 1')) {
      changed = true;
      sql.exec("DELETE FROM booking_players WHERE user_id = 5");
      sql.prepare(`INSERT INTO booking_players (booking_id,chat_id,user_id,slug,name,created_at)
        VALUES (1,-123,8,'u8','Sam',?)`).run(now - HOUR);
    }
    return batch(statements);
  };
  await runMaintenance(env, now);
  expect(changed).toBe(true);
  expect(reminders()[0].body.text).toContain('Sam');
  expect(reminders()[0].body.text).not.toContain('Bob');
});

it('retains the unsent reminder when Leave is undone after the deadline', async () => {
  const actor = { id: 5, first_name: 'Bob' };
  const left = await leaveBooking(env, -123, 1, actor);
  const restored = await undoOwnSlot(env, -123, left.undo, actor);
  expect(restored.status).toBe('joined');
  expect(sql.prepare('SELECT reminder_sent,pre_reminder_sent FROM booking_players').get())
    .toEqual({ reminder_sent: 0, pre_reminder_sent: 1 });
  await runMaintenance(env, now);
  await runMaintenance(env, now + 60000);
  expect(reminders()).toHaveLength(1);
});
