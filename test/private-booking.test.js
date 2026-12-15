import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import worker, { handleUpdate } from '../src/index.js';
import { d1, schemaDb } from './d1.js';

const group = -100123456789;
const from = { id: 77, first_name: 'Player' };
const chat = { id: from.id, type: 'private' };
const message = { message_id: 7, from, chat, photo: [{ file_id: 'photo', width: 320, height: 1280 }] };
const sample = readFileSync(new URL('./fixtures/receipts/holdout-25.jpg', import.meta.url));
let db, env, calls, membership, seq;
const tap = (data, id = 101) => handleUpdate(env, { callback_query: {
  id: 'tap', from, data, message: { chat, message_id: id, from: { id: 100, is_bot: true } },
} });
const draft = () => db.prepare('SELECT * FROM booking_drafts').get();
const bookings = () => db.prepare('SELECT * FROM bookings').all();
const groupWrites = () => calls.filter(c => c.body.chat_id === group && c.method !== 'getChatMember');

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-15T23:59:00+08:00'));
  db = schemaDb();
  env = { DB: d1(db), ALLOWED_CHATS: String(group), BOT_TOKEN: 'test', OWNER_USER_ID: '77',
    ADMIN_SECRET: 'admin', WEBHOOK_SECRET: 'hook',
    AI: { run: vi.fn(async () => { throw new Error('4006: daily free allocation exhausted'); }) } };
  calls = [];
  membership = { status: 'member' };
  seq = 100;
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    if (url.includes('/file/bot')) return new Response(sample);
    const method = url.split('/').at(-1);
    const body = JSON.parse(init.body);
    calls.push({ method, body });
    if (method === 'getFile') return Response.json({ ok: true, result: { file_path: 'photo.jpg' } });
    if (method === 'getChatMember') return Response.json({ ok: Boolean(membership), result: membership });
    if (method === 'sendMessage') return Response.json({ ok: true, result: body.ephemeral_message_parameters
      ? { ephemeral_message_id: ++seq } : { message_id: ++seq } });
    return Response.json({ ok: true, result: true });
  }));
});
afterEach(() => {
  db.close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('handles a failed recognition service entirely in DM until Add, then posts to the designated board only', async () => {
  env.DATA_CHAT_ID = '-1007777777';
  const pending = [];
  const webhook = () => worker.fetch(new Request('https://test.invalid/webhook', {
    method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': 'hook' },
    body: JSON.stringify({ message, update_id: 8888 }),
  }), env, { waitUntil: p => pending.push(p) });
  expect((await webhook()).status).toBe(200);
  await Promise.all(pending);
  await webhook();
  expect(env.AI.run).toHaveBeenCalledTimes(6);
  expect(groupWrites()).toEqual([]);
  expect(calls.filter(c => c.method === 'sendMessage')).toHaveLength(1);
  const form = calls.find(c => c.method === 'sendMessage').body;
  expect(form.chat_id).toBe(from.id);
  expect(form.ephemeral_message_parameters).toBeUndefined();
  expect(form.text).toContain('local reader');
  expect(draft()).toMatchObject({ chat_id: from.id, wizard_message_id: 101, wizard_ephemeral: 0 });
  expect(JSON.parse(draft().payload)).toMatchObject({
    directGroupId: group, court: '4', date: { d: 16 }, start: { h: 14, mi: 0 }, end: { h: 15, mi: 0 },
  });
  expect(bookings()).toEqual([]);
  await tap('bw:1:y', 500);
  expect(bookings()).toEqual([]);
  membership = { status: 'left' };
  await tap('bw:1:y');
  expect(bookings()).toEqual([]);
  expect(groupWrites()).toEqual([]);
  membership = { status: 'member' };
  await tap('bw:1:y');
  await tap('bw:1:y');
  expect(bookings()).toMatchObject([{ chat_id: -1007777777, court: '4', created_by_user_id: from.id,
    starts_at: Date.parse('2026-12-16T14:00:00+08:00'), screenshot_chat_id: group }]);
  expect(draft()).toBeUndefined();
  expect(calls.some(c => c.method === 'editMessageText' && c.body.chat_id === from.id
    && c.body.text.includes('Added to the group board'))).toBe(true);
  expect(groupWrites().some(c => c.body.text?.includes('local reader') || c.body.ephemeral_message_parameters)).toBe(false);
});

it('stops calling the same limited AI binding until the UTC reset', async () => {
  await handleUpdate(env, { message });
  const first = env.AI.run.mock.calls.length;
  await handleUpdate(env, { message: { ...message, message_id: 8 } });
  expect(env.AI.run).toHaveBeenCalledTimes(first);
  expect(draft().id).toBe(2);
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-16T08:00:01+08:00'));
  await handleUpdate(env, { message: { ...message, message_id: 9 } });
  expect(env.AI.run).toHaveBeenCalledTimes(2 * first);
});

it.each([null, { status: 'left' }, { status: 'kicked' }, { status: 'restricted', is_member: false }])(
  'fails closed for an unverified DM sender including the owner (%j)', async result => {
    membership = result;
    await handleUpdate(env, { message });
    expect(calls.some(c => c.method === 'getFile')).toBe(false);
    expect(env.AI.run).not.toHaveBeenCalled();
    expect(groupWrites()).toEqual([]);
    expect(draft()).toBeUndefined();
  });

it('never guesses the target when multiple groups are configured', async () => {
  env.ALLOWED_CHATS += ',-100987654';
  await handleUpdate(env, { message });
  expect(env.AI.run).not.toHaveBeenCalled();
  expect(draft()).toBeUndefined();
  expect(groupWrites()).toEqual([]);
});

it('keeps typed commands, private replies and cancellation in the DM', async () => {
  const command = { from, chat, message_id: 11, text: '/book tomorrow c3 8pm' };
  await handleUpdate(env, { message: command });
  expect(JSON.parse(draft().payload).court).toBe('3');
  await tap('bw:1:x:c');
  await tap('bw:1:u:c');
  const prompt = calls.filter(c => c.method === 'sendMessage').at(-1).body;
  expect(prompt.ephemeral_message_parameters).toBeUndefined();
  await handleUpdate(env, { message: { ...command, text: '4', message_id: 12, reply_to_message: { message_id: 102 } } });
  expect(JSON.parse(draft().payload).court).toBe('4');
  await tap('bw:1:n');
  expect(draft()).toBeUndefined();
  expect(groupWrites()).toEqual([]);
  expect(bookings()).toEqual([]);
  expect(env.AI.run).not.toHaveBeenCalled();
});

it('cannot redirect an existing form by changing the configured group', async () => {
  await handleUpdate(env, { message: { from, chat, message_id: 11, text: '/book tomorrow c3 8pm' } });
  env.ALLOWED_CHATS = '-100987654';
  await tap('bw:1:y');
  expect(bookings()).toEqual([]);
});

it('still enforces a negative AI reading even if another request fails', async () => {
  env.AI.run.mockImplementation(async (_, input) => {
    if (input.question?.startsWith('Copy the large')) return { answer: 'Payment pending' };
    throw new Error('unavailable');
  });
  await handleUpdate(env, { message });
  expect(draft()).toBeUndefined();
  expect(bookings()).toEqual([]);
  expect(groupWrites()).toEqual([]);
});

it('a direct attachment cannot auto-add even when Cloudflare accepts every field', async () => {
  const court = 'Squash Court 04', when = 'Wed, 16 Dec, 2 pm';
  env.AI.run.mockImplementation(async (_, input) => {
    if (input.messages) {
      const fields = input.messages[0].content[0].text.includes('payment item')
        ? { sport: 'Squash', slot: '16 Dec, 2 pm' } : { venue: 'Yio Chu Kang Squash Centre', court, when };
      return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(fields) } }] };
    }
    return { answer: input.question.startsWith('Copy the large') ? 'Booking confirmed!'
      : input.question.startsWith('What sport') ? 'Squash' : JSON.stringify({ confirmed: true, court, when }) };
  });
  await handleUpdate(env, { message: { ...message, caption: '/book' } });
  expect(JSON.parse(draft().payload)).toMatchObject({ court: '4', start: { h: 14 } });
  expect(bookings()).toEqual([]);
  expect(groupWrites()).toEqual([]);
});

it('registers /book privately, reads the result back and preserves all other Telegram settings', async () => {
  const menus = new Map();
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    const body = JSON.parse(init.body), name = body.scope?.type ?? 'default';
    const command = url.split('/').at(-1);
    calls.push(command);
    if (command === 'getMyCommands') return Response.json({ ok: true, result: menus.get(name) ??
      [{ command: 'book', description: 'Book' }, { command: 'help', description: 'Help' }] });
    if (command === 'setMyCommands') menus.set(name, body.commands);
    return Response.json({ ok: true, result: true });
  }));
  const setup = auth => worker.fetch(new Request('https://test.invalid/setup?commands=book', {
    method: 'POST', headers: { Authorization: 'Bearer ' + auth },
  }), env);
  expect((await setup('wrong')).status).toBe(403);
  expect(calls).toHaveLength(0);
  expect((await setup('admin')).status).toBe(200);
  expect(menus.size).toBe(3);
  for (const menu of menus.values()) expect(menu).toEqual([
    { command: 'book', description: 'Book', is_ephemeral: true }, { command: 'help', description: 'Help' },
  ]);
  expect(new Set(calls)).toEqual(new Set(['getMyCommands', 'setMyCommands']));
  expect((await setup('admin')).status).toBe(200);
  expect(calls.filter(m => m === 'setMyCommands')).toHaveLength(3);
});
