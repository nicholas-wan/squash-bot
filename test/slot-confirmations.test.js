import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import worker, { handleUpdate } from '../src/index.js';
import { signInitData } from '../src/miniapp-auth.js';
import { clearAdminCache } from '../src/players.js';
import { d1, schemaDb } from './d1.js';

const now = Date.UTC(2026, 11, 7, 10);
const actor = { id: 6, first_name: 'Mel', username: 'mel' };
let sql, env, requests, nextId;

beforeEach(() => {
  vi.useFakeTimers({ now, toFake: ['Date'] });
  clearAdminCache();
  sql = schemaDb();
  sql.prepare(`INSERT INTO bookings
    (id, chat_id, court, starts_at, ends_at, reminder_at, pre_reminder_at, capacity, created_at)
    VALUES (1, -123, '4', ?, ?, ?, ?, 3, ?)`).run(
    now + 3 * 3600000, now + 4 * 3600000, now - 8 * 3600000, now + 3600000, now);
  sql.prepare(`INSERT INTO booking_players (booking_id, chat_id, user_id, slug, name, created_at)
    VALUES (1, -123, 5, 'u5', 'Bob', ?)`).run(now);
  env = { BOT_TOKEN: 'test', ALLOWED_CHATS: '-123', DB: d1(sql) };
  requests = [];
  nextId = 500;
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    const method = String(url).split('/').at(-1);
    const body = JSON.parse(init.body);
    requests.push({ method, body });
    const result = method === 'getChatMember' ? { status: 'member' }
      : method === 'sendMessage' ? (body.ephemeral_message_parameters
        ? { ephemeral_message_id: ++nextId } : { message_id: ++nextId }) : true;
    return new Response(JSON.stringify({ ok: true, result }));
  }));
});

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); sql.close(); });

const seated = () => Boolean(sql.prepare('SELECT id FROM booking_players WHERE user_id = 6').get());
const buttons = (request) => request.body.reply_markup.inline_keyboard.flat();
const confirmation = () => requests.find((r) => r.method === 'editEphemeralMessageText'
  && /You are (on|off)/.test(r.body.text));
async function tap(data, privatePanel = true) {
  requests.length = 0;
  await handleUpdate(env, { callback_query: {
    id: `cb${++nextId}`, from: actor, data,
    message: { chat: { id: -123, type: 'supergroup' }, message_id: privatePanel ? 0 : 100,
      ...(privatePanel ? { ephemeral_message_id: 88 } : {}) },
  } });
}

it('confirms Join and Leave in the private panel and consumes each Undo exactly once', async () => {
  await tap('sb:join:1');
  expect(seated()).toBe(true);
  expect(confirmation().body.text).toContain('You are on');
  const undoJoin = buttons(confirmation()).find((b) => b.text.includes('Undo')).callback_data;
  expect(undoJoin).toMatch(/^sb:undo:[a-f0-9]{24}$/);
  const otherNotice = requests.find((r) => r.method === 'sendMessage'
    && r.body.ephemeral_message_parameters?.receiver_user_id === 5);
  expect(otherNotice.body.text).toContain('joined');
  expect(requests.some((r) => r.method === 'sendMessage'
    && r.body.ephemeral_message_parameters?.receiver_user_id === 6)).toBe(false);

  await tap(undoJoin);
  expect(seated()).toBe(false);
  expect(confirmation().body.text).toContain('You are off');
  expect(buttons(confirmation()).some((b) => b.text.includes('Undo'))).toBe(false);
  await tap(undoJoin);
  expect(seated()).toBe(false);
  expect(confirmation()).toBeUndefined();
  await tap('sb:join:1');
  await tap('sb:leave:1');
  const undoLeave = buttons(confirmation()).find((b) => b.text.includes('Undo')).callback_data;
  expect(undoLeave).toMatch(/^sb:undo:[a-f0-9]{24}$/);
  await tap(undoLeave);
  expect(seated()).toBe(true);
  await tap(undoLeave);
  expect(confirmation()).toBeUndefined();
});

it('sends a private confirmation with Undo when Join came from the public court notice', async () => {
  await tap('sb:join:1', false);
  const receipt = requests.find((r) => r.method === 'sendMessage'
    && r.body.ephemeral_message_parameters?.receiver_user_id === 6);
  expect(receipt.body.text).toContain('You are on');
  expect(buttons(receipt).find((b) => b.text.includes('Undo')).callback_data)
    .toMatch(/^sb:undo:[a-f0-9]{24}$/);
  expect(receipt.body.ephemeral_message_parameters.callback_query_id).toBeTruthy();
});

it('refuses Undo Leave once somebody else has taken the free slot', async () => {
  await tap('sb:join:1');
  await tap('sb:leave:1');
  const undo = buttons(confirmation()).find((b) => b.text.includes('Undo')).callback_data;
  sql.prepare(`INSERT INTO booking_players (booking_id, chat_id, user_id, slug, name, heads, created_at)
    VALUES (1, -123, 7, 'u7', 'Pat', 2, ?)`).run(now);
  await tap(undo);
  expect(seated()).toBe(false);
  expect(requests.find((r) => r.method === 'answerCallbackQuery').body.text).toContain('full');
});

it('refuses Undo Join after the court has started', async () => {
  await tap('sb:join:1');
  const undo = buttons(confirmation()).find((b) => b.text.includes('Undo')).callback_data;
  vi.setSystemTime(now + 3 * 3600000);
  await tap(undo);
  expect(seated()).toBe(true);
  expect(requests.find((r) => r.method === 'answerCallbackQuery').body.text).toContain('started');
});

it('sends the leaver a private receipt with Undo after a Mini App Leave', async () => {
  await tap('sb:join:1');
  requests.length = 0;
  const fields = { auth_date: String(now / 1000), start_param: 'g-123', user: JSON.stringify(actor) };
  fields.hash = await signInitData(env.BOT_TOKEN, fields);
  const jobs = [];
  const response = await worker.fetch(new Request('https://squash.test/api/app/court/1/leave', {
    method: 'POST', headers: { Authorization: `tma ${new URLSearchParams(fields)}` }, body: '{}',
  }), env, { waitUntil: (job) => jobs.push(job) });
  expect((await response.json()).ok).toBe(true);
  await Promise.all(jobs);
  expect(seated()).toBe(false);
  const receipt = requests.find((r) => r.method === 'sendMessage'
    && r.body.ephemeral_message_parameters?.receiver_user_id === 6);
  expect(receipt.body.text).toContain('You are off');
  expect(buttons(receipt).find((b) => b.text.includes('Undo')).callback_data)
    .toMatch(/^sb:undo:[a-f0-9]{24}$/);
  expect(requests.find((r) => r.method === 'sendMessage'
    && r.body.ephemeral_message_parameters?.receiver_user_id === 5).body.text).toContain('left');
});

it('restores both seats when Undo Leave reverses a player with a +1', async () => {
  await tap('sb:join:1');
  sql.prepare('UPDATE booking_players SET heads=2 WHERE user_id=6').run();
  await tap('sb:leave:1');
  const undo = buttons(confirmation()).find((b) => b.text.includes('Undo')).callback_data;
  await tap(undo);
  expect(sql.prepare('SELECT heads FROM booking_players WHERE user_id=6').get().heads).toBe(2);
  expect(confirmation().body.text).toContain('two shares');
  expect(buttons(confirmation()).some((b) => b.text.includes('Undo'))).toBe(false);
});

it('returns a one-use Undo token to the Mini App and restores its original +1 through the API', async () => {
  await tap('sb:join:1');
  sql.prepare('UPDATE booking_players SET heads=2 WHERE user_id=6').run();
  const fields = { auth_date: String(now / 1000), start_param: 'g-123', user: JSON.stringify(actor) };
  fields.hash = await signInitData(env.BOT_TOKEN, fields);
  const api = async (action, token) => {
    const jobs = [];
    const response = await worker.fetch(new Request(`https://squash.test/api/app/court/1/${action}`, {
      method: 'POST', headers: { Authorization: `tma ${new URLSearchParams(fields)}` },
      body: JSON.stringify({ token }),
    }), env, { waitUntil: (job) => jobs.push(job) });
    const result = await response.json();
    await Promise.all(jobs);
    return result;
  };
  const left = await api('leave');
  expect(left.undo).toMatch(/^[a-f0-9]{24}$/);
  expect((await api('undo', left.undo)).ok).toBe(true);
  expect(sql.prepare('SELECT heads FROM booking_players WHERE user_id=6').get().heads).toBe(2);
  expect((await api('undo', left.undo)).status).toBe('undo-expired');
});

it('keeps a saved Mini App Join successful with Undo when the following list read fails', async () => {
  const prepare = env.DB.prepare;
  let failed = false;
  env.DB.prepare = (query) => {
    if (!failed && query.includes('SELECT * FROM bookings WHERE chat_id = ? AND ends_at > ?')) {
      failed = true;
      throw new Error('temporary court-list failure');
    }
    return prepare(query);
  };
  const fields = { auth_date: String(now / 1000), start_param: 'g-123', user: JSON.stringify(actor) };
  fields.hash = await signInitData(env.BOT_TOKEN, fields);
  const jobs = [];
  const response = await worker.fetch(new Request('https://squash.test/api/app/court/1/join', {
    method: 'POST', headers: { Authorization: `tma ${new URLSearchParams(fields)}` }, body: '{}',
  }), env, { waitUntil: (job) => jobs.push(job) });
  const result = await response.json();
  await Promise.all(jobs);
  expect(failed).toBe(true);
  expect(seated()).toBe(true);
  expect(response.status).toBe(200);
  expect(result).toMatchObject({ ok: true, message: 'You are in.', refreshRequired: true });
  expect(result.undo).toMatch(/^[a-f0-9]{24}$/);
});

it('preserves both Undo buttons when one private picker sends two court joins', async () => {
  sql.prepare(`INSERT INTO bookings
    (id,chat_id,court,starts_at,ends_at,reminder_at,pre_reminder_at,created_at)
    VALUES (2,-123,'5',?,?,?,?,?)`).run(now+4*3600000,now+5*3600000,now,now,now);
  await Promise.all([tap('sb:join:1'), tap('sb:join:2')]);
  expect(requests.filter(r => r.method === 'editEphemeralMessageText')).toHaveLength(1);
  const first = buttons(confirmation()).find(b => b.text.includes('Undo')).callback_data;
  const second = requests.find(r => r.method === 'sendMessage'
    && r.body.ephemeral_message_parameters?.receiver_user_id === 6);
  expect(buttons(second).find(b => b.text.includes('Undo')).callback_data).not.toBe(first);
  expect(sql.prepare('SELECT count(*) n FROM slot_undos WHERE active=1').get().n).toBe(2);
});

it.each([400, 500])('avoids duplicate Undo after a lost edit response and retry status %i', async code => {
  const original = globalThis.fetch;
  const edits = [];
  vi.stubGlobal('fetch', async (url, init) => {
    if (!String(url).endsWith('/editEphemeralMessageText')) return original(url, init);
    edits.push(JSON.parse(init.body));
    if (edits.length === 1) throw new TypeError('response lost after edit');
    return Response.json({ ok: false, error_code: code,
      description: code === 400 ? 'message is not modified' : 'server error' });
  });
  await tap('sb:join:1');
  expect(edits).toHaveLength(2);
  expect(edits[1]).toEqual(edits[0]);
  expect(requests.some(r => r.method === 'sendMessage'
    && r.body.ephemeral_message_parameters?.receiver_user_id === actor.id)).toBe(false);
});
