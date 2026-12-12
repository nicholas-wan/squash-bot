import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { handleUpdate } from '../src/index.js';
import { clearAdminCache } from '../src/players.js';
import { d1, schemaDb } from './d1.js';

const receipt = {
  confirmed: true, court: 'Squash Court 02', when: 'Sun, 13 Dec, 9:00 pm',
};
const chat = { id: -123456789, type: 'supergroup' };
const from = { id: 21, first_name: 'Test Player' };
const admin = { id: 22, first_name: 'Test Admin' };
const member = { id: 23, first_name: 'Test Member' };
const photos = [
  { file_id: 'small', width: 90, height: 180 },
  { file_id: 'full', width: 590, height: 1280 },
];
const photoCommand = { chat, from, message_id: 32, caption: '/book', photo: photos };

describe('ActiveSG screenshot booking', () => {
  let sql, env, calls;

  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 12, 4));
    sql = schemaDb();
    env = {
      DB: d1(sql), BOT_TOKEN: 'test-token', WEBHOOK_SECRET: 'test-webhook', ALLOWED_CHATS: String(chat.id),
      AI: { run: vi.fn(async () => ({ result: { answer: JSON.stringify(receipt) } })) },
    };
    calls = [];
    let id = 100;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (url.includes('/file/bot')) return new Response(Uint8Array.of(0xff, 0xd8, 0xff));
      const method = url.split('/').at(-1);
      const body = JSON.parse(init.body);
      calls.push({ method, body });
      if (method === 'getFile') return Response.json({ ok: true, result: { file_path: 'photos/example.jpg' } });
      if (method === 'getChatMember') return Response.json({ ok: true,
        result: { status: body.user_id === admin.id ? 'administrator' : 'member' } });
      const result = body.ephemeral_message_parameters ? { ephemeral_message_id: ++id } : { message_id: ++id };
      return Response.json({ ok: true, result });
    }));
  });

  afterEach(() => {
    sql.close();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    clearAdminCache();
  });

  function webhook(update) {
    const pending = [];
    return worker.fetch(new Request('https://worker.test/webhook', {
      method: 'POST', body: JSON.stringify(update), headers: { 'X-Telegram-Bot-Api-Secret-Token': 'test-webhook' },
    }), env, { waitUntil: (promise) => pending.push(promise) }).then(async (response) => {
      await Promise.all(pending);
      return response;
    });
  }

  function bookings() {
    return sql.prepare(`SELECT court, starts_at, ends_at, created_by_user_id, source_text,
      screenshot_file_id, screenshot_kind, screenshot_chat_id FROM bookings`).all();
  }

  function privateMessages() {
    return calls.filter(({ method, body }) => method === 'sendMessage' && body.ephemeral_message_parameters)
      .map(({ body }) => body);
  }

  function tap(who, data, group = chat) {
    return handleUpdate(env, { callback_query: {
      id: 'test-tap', data, from: who, message: { chat: group, message_id: 42 },
    } });
  }

  function screenshotList(who) {
    return handleUpdate(env, { message: { chat, from: who, message_id: 41, text: '/screenshots' } });
  }

  it('adds Court 2 from the example layout, sends a receipt, and ignores webhook redelivery', async () => {
    const update = { update_id: 91, message: photoCommand };
    expect((await webhook(update)).status).toBe(200);
    await webhook(update);

    expect(calls).toContainEqual({ method: 'getFile', body: { file_id: 'full' } });
    expect(env.AI.run).toHaveBeenCalledExactlyOnceWith('@cf/moondream/moondream3.1-9B-A2B',
      expect.objectContaining({ image: 'data:image/jpeg;base64,/9j/', reasoning: false }));
    expect(bookings()).toEqual([{
      court: '2', starts_at: Date.UTC(2026, 11, 13, 13), ends_at: Date.UTC(2026, 11, 13, 14),
      created_by_user_id: from.id, source_text: 'ActiveSG screenshot',
      screenshot_file_id: 'full', screenshot_kind: 'photo', screenshot_chat_id: chat.id,
    }]);
    expect(sql.prepare('SELECT COUNT(*) AS count FROM booking_drafts').get().count).toBe(0);
    expect(privateMessages()).toContainEqual(expect.objectContaining({
      text: expect.stringContaining('Court 2 booked'),
      ephemeral_message_parameters: { receiver_user_id: from.id },
      reply_markup: { inline_keyboard: [
        [expect.any(Object), expect.objectContaining({ text: '🗑 Cancel booking' })],
        [expect.objectContaining({ text: '📎 View screenshot' })],
      ] },
    }));
    expect(calls).toContainEqual({ method: 'deleteMessage', body: { chat_id: chat.id, message_id: 32 } });
  });

  it('accepts an image sent as a file, uses a shown end time, and refuses concurrent overlaps', async () => {
    env.AI.run.mockResolvedValue({ answer: JSON.stringify({ ...receipt, when: 'Sun, 13 Dec 2026, 7 pm–8:30 pm' }) });
    const message = { ...photoCommand, photo: undefined, document: { file_id: 'file', mime_type: 'image/jpeg' } };
    await Promise.all([
      handleUpdate(env, { message }),
      handleUpdate(env, { message: { ...message, message_id: 33 } }),
    ]);
    expect(bookings()).toEqual([expect.objectContaining({
      starts_at: Date.UTC(2026, 11, 13, 11), ends_at: Date.UTC(2026, 11, 13, 12, 30),
    })]);
    expect(privateMessages().map(({ text }) => text)).toContainEqual(expect.stringContaining('overlap'));
    calls = [];
    await tap(from, 'sb:screenshot:1');
    expect(calls).toContainEqual({ method: 'sendDocument', body: expect.objectContaining({
      document: 'file', ephemeral_message_parameters: { receiver_user_id: from.id, callback_query_id: 'test-tap' },
    }) });
  });

  it('lists only permitted screenshots and sends the original photo privately on tap', async () => {
    await handleUpdate(env, { message: photoCommand });
    sql.exec(`INSERT INTO bookings
      (chat_id, court, starts_at, ends_at, reminder_at, pre_reminder_at, created_at)
      SELECT chat_id, '4', starts_at, ends_at, reminder_at, pre_reminder_at, created_at FROM bookings`);

    for (const viewer of [from, admin]) {
      calls = [];
      await screenshotList(viewer);
      const listing = privateMessages().at(-1);
      expect(listing.ephemeral_message_parameters.receiver_user_id).toBe(viewer.id);
      expect(listing.reply_markup.inline_keyboard.flat().map((button) => button.callback_data))
        .toEqual(['sb:screenshot:1', 'sb:close']);
      await tap(viewer, 'sb:screenshot:1');
      expect(calls).toContainEqual({ method: 'sendPhoto', body: expect.objectContaining({
        photo: 'full', protect_content: true,
        ephemeral_message_parameters: { receiver_user_id: viewer.id, callback_query_id: 'test-tap' },
      }) });
    }

    calls = [];
    await tap(admin, 'sb:manage');
    const managerRows = privateMessages().at(-1).reply_markup.inline_keyboard.flat();
    expect(managerRows.find((button) => button.callback_data === 'sb:pick:1').text).toMatch(/^📎/u);
    expect(managerRows.find((button) => button.callback_data === 'sb:pick:2').text).toMatch(/^✏️/u);
  });

  it('refuses an ordinary member, a different group sharing the board, and an expired booking', async () => {
    const otherChat = { ...chat, id: -87654321 };
    env.ALLOWED_CHATS += `,${otherChat.id}`;
    env.DATA_CHAT_ID = String(chat.id);
    await handleUpdate(env, { message: photoCommand });
    calls = [];
    await screenshotList(member);
    expect(privateMessages().at(-1).text).toContain('No upcoming booking screenshots');
    await tap(member, 'sb:screenshot:1');
    await tap(admin, 'sb:screenshot:1', otherChat);
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 14, 4));
    await tap(from, 'sb:screenshot:1');
    expect(calls.filter(({ method }) => method === 'sendPhoto')).toEqual([]);
    expect(calls.filter(({ method, body }) => method === 'answerCallbackQuery' && body.show_alert)).toHaveLength(3);
  });

  it.each([
    { ...receipt, confirmed: false }, { ...receipt, when: null }, { ...receipt, when: 'Mon, 13 Dec, 9:00 pm' },
    { ...receipt, when: 'Sat, 13 Dec 2025, 9:00 pm' },
  ])('leaves the board alone for invalid receipt fields %j', async (fields) => {
    env.AI.run.mockResolvedValue({ answer: JSON.stringify(fields) });
    await handleUpdate(env, { message: photoCommand });
    expect(bookings()).toEqual([]);
    expect(privateMessages()).toHaveLength(1);
  });

  it('does not download photos without a /book caption or from outside allowed groups', async () => {
    await handleUpdate(env, { message: { ...photoCommand, caption: 'Our receipt' } });
    await handleUpdate(env, { message: { ...photoCommand, chat: { ...chat, id: -44 } } });
    expect(bookings()).toEqual([]);
    expect(calls).toEqual([]);
    expect(env.AI.run).not.toHaveBeenCalled();
  });
});
