import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runMaintenance } from '../src/bookings.js';
import { telegram } from '../src/telegram.js';
import { d1, schemaDb } from './d1.js';

const now = Date.UTC(2026, 11, 7, 2);
const HOUR = 3600000;
let sql, env, jobs, attempts, visible;

beforeEach(() => {
  vi.useFakeTimers({ now, toFake: ['Date'] });
  sql = schemaDb();
  jobs = [];
  attempts = 0;
  visible = [];
  env = { DB: d1(sql), BOT_TOKEN: '42:test', ALLOWED_CHATS: '-123',
    REMINDER_RECOVERY: { send: async (body) => { jobs.push(body); } } };
  sql.prepare(`INSERT INTO bookings (id,chat_id,court,starts_at,ends_at,reminder_at,
    pre_reminder_at,pre_reminder_sent,created_at) VALUES (1,-123,'4',?,?,?,?,1,?)`)
    .run(now + 9 * HOUR, now + 10 * HOUR, now - 60000, now + 7 * HOUR, now - 2 * HOUR);
  sql.prepare(`INSERT INTO booking_players (booking_id,chat_id,user_id,slug,name,created_at)
    VALUES (1,-123,5,'u5','Bob',?)`).run(now - 2 * HOUR);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  sql.close();
});

function mockTelegram(firstOutcome) {
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    const method = String(url).split('/').at(-1);
    const body = JSON.parse(init.body);
    if (method === 'sendMessage' && body.text.includes('Squash today!')) {
      attempts++;
      if (attempts === 1 && firstOutcome === 'api-error') {
        return Response.json({ ok: false, error_code: 500, description: 'Internal Server Error' });
      }
      // The provider has accepted and displayed this message before its answer fails.
      visible.push(body.text);
      if (attempts === 1 && firstOutcome === 'connection-reset') throw new TypeError('connection reset after acceptance');
      if (attempts === 1 && firstOutcome === 'empty') return Response.json({});
      if (attempts === 1 && firstOutcome === 'null') return Response.json(null);
      if (attempts === 1 && firstOutcome === 'missing-result') return Response.json({ ok: true });
      if (attempts === 1 && firstOutcome === 'decode-error') return new Response('{"ok":true,"result":');
    }
    return Response.json({ ok: true, result: method === 'sendMessage' ? { message_id: 500 + attempts } : true });
  }));
}

it.each(['connection-reset', 'decode-error', 'empty', 'null', 'missing-result'])('does not resend an accepted reminder after an ambiguous %s', async (outcome) => {
  mockTelegram(outcome);
  await runMaintenance(env, now);
  expect(sql.prepare('SELECT reminder_sent FROM bookings').get().reminder_sent).toBe(1);
  expect(jobs).toHaveLength(0);
  vi.setSystemTime(now + 60000);
  await runMaintenance(env, now + 60000);
  vi.setSystemTime(now + 120000);
  await runMaintenance(env, now + 120000);
  expect(attempts).toBe(1);
  expect(visible).toHaveLength(1);
  expect(sql.prepare('SELECT COUNT(*) AS n FROM sent_messages WHERE reminder_owner_id = 1').get().n).toBe(0);
});

it('still retries a definite Bot API 500 rejection', async () => {
  mockTelegram('api-error');
  expect((await runMaintenance(env, now)).ok).toBe(false);
  expect(sql.prepare('SELECT reminder_sent FROM bookings').get().reminder_sent).toBe(0);
  expect(jobs).toHaveLength(1);
  vi.setSystemTime(now + 60000);
  await runMaintenance(env, now + 60000);
  expect(attempts).toBe(2);
  expect(visible).toHaveLength(1);
  expect(sql.prepare('SELECT COUNT(*) AS n FROM sent_messages WHERE reminder_owner_id = 1').get().n).toBe(1);
});

it('does not mark a missing bot token as an ambiguous transport failure', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const result = await telegram({}, 'sendMessage', { chat_id: -123, text: 'test' });
  expect(result.ok).toBe(false);
  expect(result.transportError).not.toBe(true);
  expect(result.description).toContain('BOT_TOKEN is missing');
  expect(fetch).not.toHaveBeenCalled();
});
