import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { restoreBoardButtons, runMaintenance, updateBoard, updateBooking } from '../src/bookings.js';
import { pruneBookingDrafts } from '../src/wizard.js';
import { nextMaintenanceDue } from '../src/maintenance-schedule.js';
import { PhotonImage } from '@cf-wasm/photon';
import { sampleImage } from './receipt-fixture.js';
import worker, { handleUpdate } from '../src/index.js';
import { clearAdminCache } from '../src/players.js';
import { d1, schemaDb } from './d1.js';

const sample = sampleImage(1, false, true);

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
  let sql, env, calls, readDetails, readStatus, readSport, slot, payment, readIndependent;
  const answer = value => ({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }] });

  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 12, 4));
    sql = schemaDb();
    readDetails = vi.fn(async () => ({ result: { answer: JSON.stringify(receipt) } }));
    readStatus = vi.fn(async () => ({ answer: 'Booking confirmed!' }));
    readSport = vi.fn(async () => ({ answer: 'Squash' }));
    slot = { venue: 'Yio Chu Kang Squash Centre', court: receipt.court, when: receipt.when };
    payment = { sport: 'Squash', slot: '13 Dec, 9:00 pm' };
    readIndependent = vi.fn(async input =>
      answer(input.messages[0].content[0].text.includes('payment item') ? payment : slot));
    env = {
      DB: d1(sql), BOT_TOKEN: 'test-token', WEBHOOK_SECRET: 'test-webhook', ALLOWED_CHATS: String(chat.id),
      AI: { run: vi.fn(async (_, input) =>
        input.messages ? readIndependent(input)
          : input.question.startsWith('Copy the large heading') ? readStatus()
          : input.question.startsWith('What sport') ? readSport() : readDetails()) },
    };
    calls = [];
    let id = 100;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (url.includes('/file/bot')) return new Response(sample);
      const method = url.split('/').at(-1);
      const body = init.body instanceof FormData
        ? Object.fromEntries([...init.body].map(([k,v]) => [k, k === 'photo' ? v : JSON.parse(v)]))
        : JSON.parse(init.body);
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

    const download = globalThis.fetch.mock.calls.find(([url]) => url.includes('/file/bot'));
    expect(download[1].redirect).toBe('manual');
    expect(calls).toContainEqual({ method: 'getFile', body: { file_id: 'full' } });
    expect(env.AI.run).toHaveBeenCalledTimes(6);
    expect(new Set(env.AI.run.mock.calls.map(([, input]) => input.question).filter(Boolean)).size).toBe(4);
    expect(env.AI.run).toHaveBeenCalledWith('@cf/moondream/moondream3.1-9B-A2B',
      expect.objectContaining({ image: expect.stringMatching(/^data:image\/jpeg;base64,/), reasoning: false }));
    expect(bookings()).toEqual([{
      court: '2', starts_at: Date.UTC(2026, 11, 13, 13), ends_at: Date.UTC(2026, 11, 13, 14),
      created_by_user_id: from.id, source_text: 'ActiveSG screenshot',
      screenshot_file_id: 'crop:v1', screenshot_kind: 'photo', screenshot_chat_id: chat.id,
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

  const reviews = () => sql.prepare('SELECT draft_id, expires_at, length(jpeg) AS size FROM receipt_review_crops').all();
  function onlyDraft() {
    expect(bookings()).toHaveLength(0);
    expect(reviews()).toHaveLength(1);
    expect(privateMessages().at(-1).text).toContain('No booking added');
    expect(calls.some(c => c.body.text?.includes('📌 <b>Courts</b>'))).toBe(false);
    expect(sql.prepare('SELECT count(*) AS n FROM booking_players').get().n).toBe(0);
    expect(sql.prepare('SELECT count(*) AS n FROM booking_audit').get().n).toBe(0);
  }

  it.each([
    { when: 'Mon, 14 Dec, 9 pm' }, { when: 'Sun, 13 Dec, 9 am' },
    { when: 'Sun, 13 Dec, 9 pm - 9:30 pm' }, { when: 'Sun, 13 Dec 2027, 9 pm' },
    { court: 'Squash Court 04' }, { court: 'Court ??' }, { venue: 'Another Squash Centre' },
    { when: null }, { extra: 'second booking' },
  ])('requires review if the independent reader reports %j', async change => {
    Object.assign(slot, change);
    await handleUpdate(env, { message: photoCommand });
    onlyDraft();
  });

  it.each(['14 Dec, 9 pm', '13 Dec, 9 am', '13 Dec, 8:59 pm', '13 Nov, 9 pm',
    '12 Dec, 12:18 pm', '13 Dec, 9 pm and 14 Dec, 9 pm', '13 Dec, 9', '', null])(
    'requires review for a payment slot of %j', async value => {
      payment.slot = value;
      await handleUpdate(env, { message: photoCommand });
      onlyDraft();
    });

  it('requires manual review for a court outside the venue range even if both models agree', async () => {
    slot.court = 'Squash Court 12';
    readDetails.mockResolvedValue({ answer: JSON.stringify({ ...receipt, court: slot.court }) });
    await handleUpdate(env, { message: photoCommand });
    onlyDraft();
  });

  it('isolates the payment and court images from each other and the full upload', async () => {
    await handleUpdate(env, { message: photoCommand });
    const reads = env.AI.run.mock.calls.filter(([id]) => id === '@cf/qwen/qwen3.8-27b');
    expect(reads).toHaveLength(2);
    const strips = reads.map(([, input]) => input.messages[0].content[1].image_url.url);
    expect(new Set(strips).size).toBe(2);
    for (const url of strips) {
      const crop = PhotonImage.new_from_byteslice(Buffer.from(url.split(',')[1], 'base64'));
      try { expect(crop.get_height()).toBeLessThan(170); } finally { crop.free(); }
    }
  });

  it.each([{}, { choices: [{ finish_reason: 'length', message: { content: '{}' } }] },
    { choices: [{ finish_reason: 'stop', message: { content: '{broken' } }] }])(
    'fails closed on a malformed independent response %j', async result => {
      readIndependent.mockResolvedValueOnce(result);
      await handleUpdate(env, { message: photoCommand });
      onlyDraft();
    });

  it('routes an independent model timeout to private review', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.UTC(2026,11,12,4));
      readIndependent.mockImplementationOnce(() => new Promise(() => {}));
      const pending = handleUpdate(env, { message: photoCommand });
      await vi.advanceTimersByTimeAsync(18500);
      await pending;
      onlyDraft();
    } finally { vi.useRealTimers(); }
  });

  it('retains the photo, tags and guest only on explicit approval by the uploader', async () => {
    payment.sport = 'Tennis';
    await handleUpdate(env, { message: { ...photoCommand, caption: '/book @Alice +1' } });
    onlyDraft();
    expect(reviews()[0].size).toBeGreaterThan(0);
    await tap(admin, 'bw:1:y');
    await tap(from, 'bw:1:o');
    await tap(from, 'bw:1:x:b');
    onlyDraft();
    await tap(from, 'bw:1:y');
    await tap(from, 'bw:1:y');
    expect(bookings()).toMatchObject([{ court: '2', screenshot_file_id: 'crop:v1' }]);
    expect(reviews()).toEqual([]);
    expect(roster().reduce((total, player) => total + player.heads, 0)).toBe(3);
  });

  // Automatic import is limited to the next 14 days and at most two hours.
  // Every other check agrees on these, so only that limit sends them to review.
  it.each([
    ['more than 14 days ahead', 'Wed, 30 Dec, 9:00 pm', '30 Dec, 9:00 pm'],
    ['longer than two hours', 'Sun, 13 Dec, 7:00 pm - 9:30 pm', '13 Dec, 7:00 pm'],
  ])('sends a fully verified booking %s to review instead of adding it', async (_, when, paid) => {
    readDetails = vi.fn(async () => ({ result: { answer: JSON.stringify({ ...receipt, when }) } }));
    slot.when = when;
    payment.slot = paid;
    await handleUpdate(env, { message: photoCommand });
    onlyDraft();
    expect(privateMessages().at(-1).text).toContain('looks unusual');
    expect(reviews()[0].size).toBeGreaterThan(0);
  });

  // Telegram's own size fields can be missing; the downloaded bytes decide.
  it.each([
    ['over 5 MB with no size given anywhere', () => {
      const big = new Uint8Array(5 * 1024 * 1024 + 1);
      big.set(sample.subarray(0, 4));
      return big;
    }, 'too large'],
    ['neither a JPEG nor a PNG', () => new TextEncoder().encode('GIF89a not a screenshot'), 'JPEG or PNG'],
  ])('refuses an image %s before any recognition', async (_, bytes, refusal) => {
    const body = bytes();
    const telegramFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (url, init) =>
      url.includes('/file/bot') ? new Response(body) : telegramFetch(url, init)));
    await handleUpdate(env, { message: photoCommand });
    expect(env.AI.run).not.toHaveBeenCalled();
    expect(bookings()).toEqual([]);
    expect(privateMessages().at(-1).text).toContain(refusal);
  });

  // The test below never had a photo to discard: the 01 cross-check already
  // blanks the court, so the review is partial and saves no crop. This one
  // starts from a review that holds a photo and changes the court alone.
  it('leaves the saved photo off when only the court is changed in a review', async () => {
    payment.sport = 'Tennis';
    await handleUpdate(env, { message: photoCommand });
    onlyDraft();
    expect(reviews()[0].size).toBeGreaterThan(0);
    await tap(from, 'bw:1:x:c');
    await tap(from, 'bw:1:c:0');
    await tap(from, 'bw:1:y');
    expect(bookings()).toMatchObject([{ court: '1', screenshot_file_id: null }]);
    expect(sql.prepare('SELECT count(*) AS n FROM booking_screenshot_crops').get().n).toBe(0);
    expect(reviews()).toEqual([]);
  });

  it('discards mismatched proof if the court is changed during review', async () => {
    slot.court = 'Squash Court 01';
    await handleUpdate(env, { message: photoCommand });
    await tap(from, 'bw:1:x:c');
    await tap(from, 'bw:1:c:0');
    await tap(from, 'bw:1:y');
    expect(bookings()).toMatchObject([{ court: '1', screenshot_file_id: null }]);
    expect(reviews()).toEqual([]);
  });

  it('does not allow a duplicate after a conflict, even on an override callback', async () => {
    await handleUpdate(env, { message: photoCommand });
    payment.slot = '';
    await handleUpdate(env, { message: { ...photoCommand, message_id: 88 } });
    await tap(from, 'bw:1:y');
    await tap(from, 'bw:1:o');
    expect(bookings()).toHaveLength(1);
    await tap(from, 'bw:1:n');
    expect(reviews()).toEqual([]);
  });

  it.each([true,false])('expires unconfirmed review and image after 30 min (crop %s)', async hasCrop => {
    payment.slot = '';
    if (!hasCrop) {
      const send = globalThis.fetch;
      vi.stubGlobal('fetch', (url, init) => url.includes('/file/bot')
        ? new Response(Uint8Array.of(255,216,255)) : send(url,init));
    }
    await handleUpdate(env, { message: photoCommand });
    onlyDraft();
    const expires = Date.now() + 1800000;
    expect(reviews()[0].expires_at).toBe(expires);
    expect(await nextMaintenanceDue(env, Date.now())).toBeLessThanOrEqual(expires);
    await pruneBookingDrafts(env, expires);
    expect(reviews()).toHaveLength(0);
    await tap(from, 'bw:1:y');
    expect(bookings()).toEqual([]);
  });

  it('expires a close-to-play review before the next maintenance sweep', async () => {
    const start = Date.UTC(2026,11,13,13);
    vi.spyOn(Date, 'now').mockReturnValue(start - 60000);
    slot.when = 'Sun, 13 Dec, 9 am';
    await handleUpdate(env, { message: photoCommand });
    onlyDraft();
    expect(reviews()[0].expires_at).toBe(start);
    vi.spyOn(Date, 'now').mockReturnValue(start);
    await tap(from, 'bw:1:y');
    expect(bookings()).toEqual([]);
    expect(reviews()).toEqual([]);
  });

  it('keeps a replaced or cancelled review from creating a booking', async () => {
    payment.slot = '';
    await handleUpdate(env, { message: photoCommand });
    await handleUpdate(env, { message: { ...photoCommand, message_id: 34 } });
    expect(privateMessages().at(-1).text).toContain('earlier unfinished form was replaced');
    await tap(from, 'bw:1:y');
    onlyDraft();
    expect(reviews()[0].draft_id).toBe(2);
    await tap(from, 'bw:2:n');
    expect(reviews()).toEqual([]);
    await tap(from, 'bw:2:y');
    expect(bookings()).toEqual([]);
  });

  it('does not publish a photo missing the payment section', async () => {
    const send = globalThis.fetch;
    vi.stubGlobal('fetch', (url, init) => url.includes('/file/bot') ? new Response(sampleImage()) : send(url,init));
    await handleUpdate(env, { message: photoCommand });
    onlyDraft();
    expect(readIndependent).not.toHaveBeenCalled();
  });

  it('rejects a redirected Telegram download without following it or invoking AI', async () => {
    const send = globalThis.fetch;
    const fetchMock = vi.fn(async (url, init) => url.includes('/file/bot')
      ? Response.redirect('https://example.invalid/redirected', 302) : send(url, init));
    vi.stubGlobal('fetch', fetchMock);
    await handleUpdate(env, { message: photoCommand });
    expect(fetchMock.mock.calls.some(([url]) => url.includes('example.invalid'))).toBe(false);
    expect(env.AI.run).not.toHaveBeenCalled();
    expect(bookings()).toEqual([]);
    expect(privateMessages()[0].text).toContain('download the screenshot from Telegram');
  });

  it('accepts an image sent as a file, uses a shown end time, and refuses concurrent overlaps', async () => {
    readDetails.mockResolvedValue({ answer: JSON.stringify({ ...receipt, when: 'Sun, 13 Dec 2026, 7 pm–8:30 pm' }) });
    slot.when = 'Sun, 13 Dec 2026, 7 pm–8:30 pm';
    payment.slot = '13 Dec, 7 pm';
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
    expect(calls).toContainEqual({ method: 'sendPhoto', body: expect.objectContaining({
      photo: expect.any(Blob), ephemeral_message_parameters: { callback_query_id: 'test-tap' }, protect_content: true,
    }) });
  });

  function boardRows(group = chat) {
    return calls.findLast(({ body }) => body.chat_id === group.id && body.text?.includes('📌 <b>Courts</b>'))
      .body.reply_markup.inline_keyboard;
  }

  it.each([false, true])('opens a single screenshot from the pinned board with Mini App %s', async app => {
    if (app) env.MINI_APP_URL = 'https://t.me/testbot/app';
    await handleUpdate(env, { message: photoCommand });
    const rows = boardRows();
    expect(rows[0][0]).toMatchObject(app ? { url: expect.stringContaining('startapp=') } : { callback_data: 'sb:join' });
    expect(rows).toHaveLength(1);
    const button = rows[0][1];
    expect(button.text).toBe('📎 Screenshot');
    if (app) {
      expect(button.url).toContain('startapp=g' + chat.id + '_screenshots_1&');
      expect(button).not.toHaveProperty('callback_data');
      await restoreBoardButtons(env, chat.id, 42);
      expect(calls.at(-1).body.reply_markup.inline_keyboard).toEqual(rows);
      return;
    }
    expect(button.callback_data).toBe('sb:screenshot:1');
    await tap(member, button.callback_data);
    expect(calls.some(c => c.method === 'sendPhoto')).toBe(false);
    await tap(from, button.callback_data);
    const photos = calls.filter(c => c.method === 'sendPhoto');
    expect(photos).toHaveLength(1);
    expect(photos[0].body).not.toHaveProperty('chat_id');
    expect(photos[0].body.ephemeral_message_parameters).toEqual({ callback_query_id: 'test-tap' });
    await restoreBoardButtons(env, chat.id, 42);
    expect(calls.at(-1).body.reply_markup.inline_keyboard).toEqual(rows);
  });

  it('opens the matching Mini App receipt from private buttons, including old callbacks, without sending photos', async () => {
    env.MINI_APP_URL = 'https://t.me/testbot/app';
    const url = 'https://t.me/testbot/app?startapp=g' + chat.id + '_screenshots_1&mode=compact';
    await handleUpdate(env, { message: photoCommand });
    const buttons = () => privateMessages().at(-1).reply_markup.inline_keyboard.flat();
    expect(buttons()).toContainEqual({ text: '📎 View screenshot', url });
    await screenshotList(from);
    expect(buttons()[0].url).toBe(url);
    const count = privateMessages().length;
    await tap(member, 'sb:screenshot:1');
    expect(privateMessages()).toHaveLength(count);
    await tap(from, 'sb:screenshot:1');
    expect(privateMessages()).toHaveLength(count + 1);
    expect(buttons()[0].url).toBe(url);
    expect(calls.some(c => c.method === 'sendPhoto')).toBe(false);
  });

  it('upgrades an old private receipt in place without replacing its other controls', async () => {
    await handleUpdate(env, { message: photoCommand });
    const markup = privateMessages().at(-1).reply_markup;
    env.MINI_APP_URL = 'https://t.me/testbot/app';
    calls.length = 0;
    await handleUpdate(env, { callback_query: { id: 'old', from, data: 'sb:screenshot:1',
      message: { chat, ephemeral_message_id: 77, reply_markup: markup } } });
    const edit = calls.find(c => c.method === 'editEphemeralMessageReplyMarkup');
    expect(edit.body).toMatchObject({ chat_id: chat.id, receiver_user_id: from.id, ephemeral_message_id: 77 });
    expect(edit.body.reply_markup.inline_keyboard).toEqual([markup.inline_keyboard[0],
      [{ text: '📎 View screenshot', url: expect.stringContaining('_screenshots_1&') }]]);
    expect(calls.some(c => ['sendPhoto','sendMessage'].includes(c.method))).toBe(false);
    expect(calls.find(c => c.method === 'answerCallbackQuery').body.text).toContain('Tap it again');
    const send = globalThis.fetch;
    vi.stubGlobal('fetch', (url, init) => url.endsWith('/editEphemeralMessageReplyMarkup')
      ? Response.json({ ok: false, description: 'Bad Request: message is not modified' }) : send(url, init));
    await handleUpdate(env, { callback_query: { id: 'stale', from, data: 'sb:screenshot:1',
      message: { chat, ephemeral_message_id: 77, reply_markup: markup } } });
    expect(privateMessages().at(-1).reply_markup.inline_keyboard[0][0].url).toContain('_screenshots_1&');
    expect(calls.some(c => c.method === 'sendPhoto')).toBe(false);
  });

  it('shows a private filtered picker for multiple uploads and hides it from shared sibling boards', async () => {
    const other = { id: -9876 };
    env.DATA_CHAT_ID = String(chat.id);
    env.ALLOWED_CHATS += ',' + other.id;
    await handleUpdate(env, { message: photoCommand });
    slot.court = 'Squash Court 03';
    readDetails.mockResolvedValue({ answer: JSON.stringify({ ...receipt, court: 'Squash Court 03' }) });
    await handleUpdate(env, { message: { ...photoCommand, message_id: 33, from: member } });
    expect(boardRows(other)[0]).toHaveLength(1);
    const schedule = group => calls.findLast(({ body }) => body.chat_id === group.id
      && body.text?.includes('📌 <b>Courts</b>')).body.text;
    expect(schedule(other)).not.toContain('📎');
    expect(schedule(chat).match(/📎/gu)).toHaveLength(2);
    expect(boardRows()).toHaveLength(1);
    const button = boardRows()[0][1];
    expect(button.callback_data).toBe('sb:screenshots');
    await tap(from, button.callback_data);
    expect(privateMessages().at(-1).reply_markup.inline_keyboard.flat().map(b => b.callback_data))
      .toEqual(['sb:screenshot:1', 'sb:close']);
    env.MINI_APP_URL = 'https://t.me/testbot/app';
    await updateBoard(env, chat.id);
    expect(boardRows()[0][1]).toEqual({ text: '📎 Screenshots',
      url: 'https://t.me/testbot/app?startapp=g' + chat.id + '_screenshots&mode=compact' });
    sql.exec('UPDATE bookings SET screenshot_file_id = NULL');
    await updateBoard(env, chat.id);
    expect(boardRows()[0]).toHaveLength(1);
    expect(schedule(chat)).not.toContain('📎');
  });

  it('puts the paperclip after a full court’s line', async () => {
    env.DEFAULT_CAPACITY = '1';
    await handleUpdate(env, { message: photoCommand });
    const board = calls.find(({body}) => body.text?.includes('📌 <b>Courts</b>'));
    expect(board.body.text).toContain('full 📎');
  });

  it('lists only permitted screenshots and sends the cropped photo privately on tap', async () => {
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
        photo: expect.any(Blob), protect_content: true,
        ephemeral_message_parameters: { callback_query_id: 'test-tap' },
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
    { ...receipt, when: 'Sun, 31 Feb, 9:00 pm' }, { ...receipt, when: 'Sundayish, 13 Dec, 9:00 pm' },
    { ...receipt, when: '13 Dec, 9:00 pm' }, { ...receipt, when: 'Sun, 13 Dec, 7 am - 10 pm' },
    { ...receipt, when: 'Mon, 14 Dec 2037, 9 pm' }, { ...receipt, cancelled: true },
    { ...receipt, confirmed: false }, { ...receipt, when: null }, { ...receipt, when: 'Mon, 13 Dec, 9:00 pm' },
    { ...receipt, when: 'Sat, 13 Dec 2025, 9:00 pm' },
  ])('leaves the board alone for invalid receipt fields %j', async (fields) => {
    readDetails.mockResolvedValue({ answer: JSON.stringify(fields) });
    await handleUpdate(env, { message: photoCommand });
    expect(bookings()).toEqual([]);
    expect(privateMessages()).toHaveLength(1);
  });

  it.each([undefined, 'My court'])('imports the pinned owner’s photo with caption %s', async caption => {
    env.OWNER_USER_ID = String(from.id);
    await handleUpdate(env, { message: { ...photoCommand, caption } });
    expect(calls[0].method).toBe('deleteMessage');
    expect(bookings()).toHaveLength(1);
    expect(privateMessages().at(-1).text).toContain('Court 2 booked');
  });

  it.each([
    { court: 'Squash Court 04' }, { when: 'Mon, 14 Dec, 9:00 pm' },
    { when: 'Sun, 13 Dec, 9:00 am' }, { when: 'Sun, 13 Dec, 9 pm - 9:30 pm' },
    { confirmed: false },
  ])('rejects a contradictory second read %j before writing anything', async change => {
    readDetails.mockResolvedValueOnce({ answer: JSON.stringify(receipt) })
      .mockResolvedValueOnce({ answer: JSON.stringify({ ...receipt, ...change }) });
    await handleUpdate(env, { message: photoCommand });
    expect(bookings()).toHaveLength(0);
    expect(privateMessages()[0].text).toContain('No booking added');
  });

  function useImage(bytes) {
    const send = globalThis.fetch;
    vi.stubGlobal('fetch', (url, init) => url.includes('/file/bot') ? new Response(bytes) : send(url, init));
  }

  function readPair(first, second) {
    for (const fields of [first, second]) {
      readDetails.mockResolvedValueOnce({ answer: JSON.stringify({ ...receipt, ...fields }) });
    }
  }

  function draft() {
    return JSON.parse(sql.prepare('SELECT payload FROM booking_drafts').get().payload);
  }

  // The JPEGs are invented TEST PLAYER examples from bench/receipts/page.html.
  // No real screenshot, API access or generated dataset directory is needed.
  it.each([
    ['holdout-25', { court: 'Squash Court 01', when: 'Wed, 16 Dec, 9:00 pm' },
      { court: 'Squash Court 09', when: 'Wed, 16 Dec, 2:00 pm' }, '4', 16, 14, 6],
    ['holdout-12', { court: 'Squash Court 01', when: 'Thu, 24 Dec' },
      { court: 'Squash Court 01', when: 'Thu, 24 Dec' }, '1', 24, 15, 4],
    ['dev-24', { court: 'Squash Court 07', when: 'Sun, 20 Dec, 5:00 pm - 6:00 pm' },
      { court: 'Squash Court 09', when: 'Sun, 20 Dec, 5:00 pm' }, '4', 20, 17, 4],
  ])('recovers the exact slot in %s for review with no extra calls', async (id, a, b, court, day, hour, callsExpected) => {
    useImage(readFileSync(new URL(`./fixtures/receipts/${id}.jpg`, import.meta.url)));
    readPair(a, b);
    readIndependent.mockRejectedValue(new Error('unavailable'));
    await handleUpdate(env, { message: photoCommand });
    onlyDraft();
    expect(env.AI.run).toHaveBeenCalledTimes(callsExpected);
    expect(draft()).toMatchObject({
      date: { y: 2026, mo: 12, d: day }, court, start: { h: hour, mi: 0 }, end: { h: hour + 1, mi: 0 },
      receiptReview: { hasPhoto: true },
    });
    await tap(member, 'bw:1:y');
    onlyDraft();
    await tap(from, 'bw:1:y');
    expect(bookings()).toMatchObject([{ court, starts_at: Date.UTC(2026, 11, day, hour - 8) }]);
  });

  it('never lets the first answer win a time conflict hidden by a copied court', async () => {
    useImage(sampleImage());
    readPair({ court: 'Squash Court 01' }, { court: 'Squash Court 09', when: 'Sun, 13 Dec, 2 pm' });
    await handleUpdate(env, { message: { ...photoCommand, caption: '/book @Alice' } });
    onlyDraft();
    expect(draft()).toMatchObject({ date: { d: 13 }, court: null, start: null, end: null });
    expect(privateMessages()[0].reply_markup.inline_keyboard.flat().some(b => b.callback_data === 'bw:1:y')).toBe(false);
    expect(reviews()[0].size).toBeNull();
    await tap(from, 'bw:1:y');
    expect(bookings()).toEqual([]);
    await tap(from, 'bw:1:c:3');
    await tap(from, 'bw:1:t:3');
    await tap(from, 'bw:1:y');
    expect(bookings()).toMatchObject([{ court: '4', starts_at: Date.UTC(2026, 11, 13, 9), screenshot_file_id: null }]);
    expect(roster().map(p => p.slug)).toContain('@alice');
  });

  it('uses a verified crop to break a tie without promoting a review to automatic', async () => {
    readPair({ court: 'Squash Court 01', when: 'Sun, 13 Dec, 2 pm' }, {});
    await handleUpdate(env, { message: photoCommand });
    onlyDraft();
    expect(draft()).toMatchObject({ court: '2', start: { h: 21 } });
  });

  it('requires a time choice for two date-only answers without readable pixels', async () => {
    useImage(sampleImage());
    readPair({ when: 'Sun, 13 Dec' }, { when: 'Sun, 13 Dec' });
    await handleUpdate(env, { message: photoCommand });
    onlyDraft();
    expect(draft()).toMatchObject({ court: '2', date: { d: 13 }, start: null, end: null });
    expect(privateMessages()[0].text).toContain('What time?');
    await tap(from, 'bw:1:y');
    expect(bookings()).toEqual([]);
  });

  it('does not turn two unrelated partial readings into a complete booking', async () => {
    useImage(sampleImage());
    readPair({ when: 'Sun, 13 Dec' }, { court: 'Squash Court 09' });
    await handleUpdate(env, { message: photoCommand });
    expect(bookings()).toEqual([]);
    expect(reviews()).toEqual([]);
  });

  it.each([[255, 3], [225, 3], [247, 6]])(
    'asks for a visible status if the phone bar hides lettering on background %i at width %i', async (bg, width) => {
    const source = PhotonImage.new_from_byteslice(sampleImage(1, true));
    const pixels = source.get_raw_pixels();
    source.free();
    for (let y = 0; y < 45; y++) for (let x = 0; x < 370; x++) {
      const faint = y >= 12 && y < 24 && x > 90 && x < 280 && (x % 8) < width;
      const p = (y * 370 + x) * 4;
      pixels.fill(faint ? bg - 18 : bg, p, p + 3);
    }
    const image = new PhotonImage(pixels, 370, 400);
    try { useImage(image.get_bytes()); } finally { image.free(); }
    readStatus.mockResolvedValue({ answer: 'BOOKING DETAILS' });
    await handleUpdate(env, { message: photoCommand });
    expect(bookings()).toEqual([]);
    expect(reviews()).toEqual([]);
    expect(privateMessages()[0].text).toContain('status is obscured');
  });

  it('refuses a repeated key even when the last value looks legitimate', async () => {
    readDetails.mockResolvedValueOnce({ answer:
      '{"confirmed":false,"confirmed":true,"when":"Sun, 13 Dec, 9 pm","court":"Squash Court 02"}' });
    await handleUpdate(env, { message: photoCommand });
    expect(bookings()).toEqual([]);
    expect(reviews()).toEqual([]);
  });

  it('keeps only the agreed time when an independent reader contradicts the court', async () => {
    slot.court = 'Squash Court 04';
    await handleUpdate(env, { message: photoCommand });
    onlyDraft();
    expect(draft()).toMatchObject({ court: null, start: { h: 21 } });
    expect(reviews()[0].size).toBeNull();
  });

  it('does not treat agreement on a start time as agreement on duration', async () => {
    readPair({}, { when: 'Sun, 13 Dec, 9 pm - 9:30 pm' });
    readIndependent.mockRejectedValueOnce(new Error('unavailable'));
    await handleUpdate(env, { message: photoCommand });
    onlyDraft();
    expect(draft()).toMatchObject({ start: null, end: null });
  });

  it('never combines votes for different days', async () => {
    readPair({}, { when: 'Mon, 14 Dec, 9 pm' });
    await handleUpdate(env, { message: photoCommand });
    expect(bookings()).toEqual([]);
    expect(reviews()).toEqual([]);
  });

  it('requires a weekday in both readings even if the independent reader agrees', async () => {
    readPair({ when: '13 Dec 2026, 9 pm' }, {});
    await handleUpdate(env, { message: photoCommand });
    onlyDraft();
  });

  it('does not prefill the time when a payment item contradicts it', async () => {
    payment.slot = '13 Dec, 8 pm';
    await handleUpdate(env, { message: photoCommand });
    onlyDraft();
    expect(draft()).toMatchObject({ court: '2', start: null });
  });

  it.each([
    { confirmed: true, when: receipt.when, cancelled: true },
    { confirmed: true, court: 'Squash Court 07', when: 'Fri, 11 Dec, 9 pm' },
    { confirmed: true, court: 'Tennis Court 01', when: receipt.when },
  ])('retains the veto even with an incomplete or misleading reading %j', async fields => {
    readDetails.mockResolvedValueOnce({ answer: JSON.stringify(fields) });
    await handleUpdate(env, { message: photoCommand });
    expect(bookings()).toEqual([]);
    expect(reviews()).toEqual([]);
  });

  it.each(['Booking cancelled', 'Payment pending', 'Pending', 'Booking confirmed but cancelled',
    'Payment required', 'Booking not yet confirmed', 'Unpaid', 'Awaiting payment', 'Payment unsuccessful',
    'This booking was cancelled and refunded.'])(
    'refuses an inactive status %s even when both reads agree', async status => {
      readStatus.mockResolvedValue({ answer: status });
      await handleUpdate(env, { message: photoCommand });
      expect(bookings()).toEqual([]);
      expect(reviews()).toEqual([]);
      expect(privateMessages()[0].text).toContain('looks cancelled or unpaid');
    });

  // The heading scrolled out of view is the commonest phone screenshot. The
  // model then copies other page text: never automatic, never refused.
  it.each(['NONE', '', 'BOOKING DETAILS What Squash Where Yio Chu Kang', 'NEED TO CANCEL T...'])(
    'sends an unseen status %j to review rather than adding or refusing it', async status => {
      readStatus.mockResolvedValue({ answer: status });
      await handleUpdate(env, { message: photoCommand });
      onlyDraft();
      expect(privateMessages().at(-1).text).toContain('heading was not visible');
    });

  // Any two-word answer used to count as another sport, so "Squash court"
  // refused a valid squash booking outright.
  it.each(['Squash court', 'squash courts.'])('reads a sport answer of %j as squash', async sport => {
    readSport.mockResolvedValue({ answer: sport });
    await handleUpdate(env, { message: photoCommand });
    expect(bookings()).toHaveLength(1);
    expect(privateMessages().some(m => m.text.includes('not a squash booking'))).toBe(false);
  });

  it.each(['Tennis', 'Badminton', 'Table Tennis'])('refuses a %s booking read as a squash court', async sport => {
    readSport.mockResolvedValue({ answer: sport });
    await handleUpdate(env, { message: photoCommand });
    expect(bookings()).toEqual([]);
    expect(reviews()).toEqual([]);
    expect(privateMessages()[0].text).toContain('not a squash booking');
  });

  // The answers Moondream gave on 15 Dec 2026 for a real screenshot under the
  // placeholder prompts. Each refused the booking outright.
  it('opens review from one usable reading instead of refusing (15 Dec 2026 failure)', async () => {
    readDetails
      .mockResolvedValueOnce({ answer: JSON.stringify({ ...receipt, when: '13 Dec, 9:00 pm' }) })
      .mockResolvedValueOnce({ answer: JSON.stringify({ ...receipt, when: 'Day, DD Mon, 13 Dec, H:00 pm' }) });
    readStatus.mockResolvedValue({ answer: 'Need to cancel this booking?' });
    await handleUpdate(env, { message: photoCommand });
    onlyDraft();
    expect(privateMessages().at(-1).text).toContain('Only one of the two readings');
    expect(privateMessages().at(-1).text).toContain('Court 2');
  });

  it('reviews two agreeing readings that both lack the weekday', async () => {
    readDetails.mockResolvedValue({ answer: JSON.stringify({ ...receipt, when: '13 Dec, 9:00 pm' }) });
    await handleUpdate(env, { message: photoCommand });
    onlyDraft();
    expect(privateMessages().at(-1).text).toContain('weekday was not read');
  });

  it.each([
    ['its example court', { court: 'Squash Court 07' }],
    ['its example date', { when: 'Fri, 20 Nov, 7 pm' }],
  ])('discards a reading that copies %s', async (_, copy) => {
    readDetails.mockResolvedValueOnce({ answer: JSON.stringify({ ...receipt, ...copy }) });
    await handleUpdate(env, { message: photoCommand });
    onlyDraft();
    expect(privateMessages().at(-1).text).toContain('Only one of the two readings');
  });

  it.each([
    ['prose beside the object', `${JSON.stringify(receipt)} Note: this booking shows as cancelled.`],
    ['an array', `[${JSON.stringify(receipt)}]`],
    ['a court without the sport', JSON.stringify({ ...receipt, court: 'Court 2' })],
  ])('never auto-adds a reading with %s', async (_, answer) => {
    readDetails.mockResolvedValue({ answer });
    await handleUpdate(env, { message: photoCommand });
    expect(bookings()).toEqual([]);
  });

  it.each([
    ['says it is not confirmed', { confirmed: false }],
    ['adds a field', { ...receipt, cancelled: true }],
    ['shows a date that has passed', { ...receipt, when: 'Fri, 11 Dec, 9 pm' }],
  ])('refuses when either reading %s, even if the other is fine', async (_, veto) => {
    readDetails.mockResolvedValueOnce({ answer: JSON.stringify(veto) });
    await handleUpdate(env, { message: photoCommand });
    expect(bookings()).toEqual([]);
    expect(reviews()).toEqual([]);
    expect(privateMessages()[0].text).toContain('No booking added');
  });

  it('requires a weekday from the independent reader before adding automatically', async () => {
    slot.when = '13 Dec, 9 pm';
    await handleUpdate(env, { message: photoCommand });
    onlyDraft();
  });

  it('logs codes for every import, never what was read', async () => {
    const lines = [];
    vi.spyOn(console, 'log').mockImplementation(line => lines.push(String(line)));
    await handleUpdate(env, { message: photoCommand });
    readDetails.mockResolvedValueOnce({ answer: '{"confirmed":false}' });
    await handleUpdate(env, { message: { ...photoCommand, message_id: 77 } });
    const imports = lines.filter(line => line.startsWith('Receipt import '));
    expect(imports).toHaveLength(2);
    expect(JSON.parse(imports[0].slice(15))).toMatchObject({ outcome: 'auto', reads: ['ok', 'ok'], status: 'active' });
    expect(JSON.parse(imports[1].slice(15))).toMatchObject({ outcome: 'rejected', reads: ['unconfirmed', 'ok'] });
    for (const line of imports) expect(line).not.toMatch(/Squash Court|13 Dec|Yio Chu Kang|Test Player/i);
  });

  it('distinguishes the cancellation link from cancellation, allowing equivalent dates', async () => {
    readStatus.mockResolvedValue({ answer: 'Need to cancel this booking?' });
    readDetails.mockResolvedValueOnce({ answer: JSON.stringify({ ...receipt, when: 'Sun, Dec 13, 09:00 pm' }) });
    await handleUpdate(env, { message: photoCommand });
    expect(bookings()).toMatchObject([{ court: '2', starts_at: Date.UTC(2026, 11, 13, 13) }]);
  });

  it('accepts equivalent formats across New Year', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 31, 4));
    slot.when = 'Fri, 1 Jan, 9 pm';
    payment.slot = '1 Jan, 21:00';
    readDetails.mockResolvedValueOnce({ answer: JSON.stringify({ ...receipt, when: 'Fri, 1 Jan, 9 pm' }) })
      .mockResolvedValueOnce({ answer: JSON.stringify({ ...receipt, court: 'Squash Court 2',
        when: 'Friday, 1 January 2027, 21:00 - 22:00' }) });
    await handleUpdate(env, { message: photoCommand });
    expect(bookings()).toMatchObject([{ court: '2', starts_at: Date.UTC(2027, 0, 1, 13) }]);
  });

  const roster = () => sql.prepare('SELECT user_id, slug, heads FROM booking_players ORDER BY id').all();

  it.each(['@Alice +1', '/book @Alice +1'])('books the screenshot with a player and guest via %s', async caption => {
    if (!caption.startsWith('/')) env.OWNER_USER_ID = String(from.id);
    const update = { update_id: 202, message: { ...photoCommand, caption } };
    await webhook(update);
    await webhook(update);
    expect(bookings()).toMatchObject([{ court: '2', screenshot_file_id: 'crop:v1' }]);
    expect(roster()).toEqual([
      { user_id: from.id, slug: 'u21', heads: 2 },
      { user_id: null, slug: '@alice', heads: 1 },
    ]);
    expect(privateMessages()).toHaveLength(1);
    expect(privateMessages()[0].text).toContain('Test Player +1');
    expect(privateMessages()[0].text).toContain('@Alice');
    expect(calls.filter(c => c.method === 'deleteMessage' && c.body.message_id === 32)).toHaveLength(1);
  });

  it('seats distinct handles before defaults, ignoring duplicate tags and self tags', async () => {
    env.OWNER_USER_ID = String(from.id);
    env.DEFAULT_PLAYERS = '@extra';
    await handleUpdate(env, { message: { ...photoCommand, from: { ...from, username: 'me' },
      caption: '@me @alice,@Bob @ALICE' } });
    expect(roster().map(p => p.slug)).toEqual(['@me', '@alice', '@bob']);
  });

  it('uses the owner’s single tag without making the tagged player the booker', async () => {
    env.OWNER_USER_ID = String(from.id);
    await handleUpdate(env, { message: { ...photoCommand, caption: '@alice' } });
    expect(roster().map(p => p.slug)).toEqual(['u21', '@alice']);
    expect(bookings()[0].created_by_user_id).toBe(from.id);
    await tap(member, 'sb:screenshot:1');
    expect(calls.some(c => c.method === 'sendPhoto')).toBe(false);
  });

  it('keeps a caption name mention tied to the Telegram ID on a document', async () => {
    const caption = '/book @bob 🎾 Alice';
    await handleUpdate(env, { message: { ...photoCommand, photo: undefined,
      document: { file_id: 'doc', mime_type: 'image/png' }, caption,
      caption_entities: [{ type: 'text_mention', offset: caption.indexOf('🎾'), length: '🎾 Alice'.length,
        user: { id: 101, first_name: 'Alice' } }] } });
    expect(bookings()[0]).toMatchObject({ screenshot_file_id: 'crop:v1', screenshot_kind: 'photo' });
    expect(roster().map(p => p.slug)).toEqual(['u21', 'u101', '@bob']);
  });

  it.each(['@alice @bob +1', '/book @alice +2', '+1 +1'])('refuses an invalid roster %s without partial writes', async caption => {
    env.OWNER_USER_ID = String(from.id);
    await handleUpdate(env, { message: { ...photoCommand, caption } });
    expect(bookings()).toEqual([]);
    expect(roster()).toEqual([]);
    expect(sql.prepare('SELECT * FROM booking_audit').all()).toEqual([]);
    expect(privateMessages()[0].text).toContain('No booking added');
  });

  it('removes the owner’s file before recognition and privately warns on a non-receipt', async () => {
    env.OWNER_USER_ID = String(from.id);
    readDetails.mockResolvedValue({ answer: '{"confirmed":false}' });
    await handleUpdate(env, { message: { chat, from, message_id: 40,
      document: { file_id: 'image', mime_type: 'image/png' } } });
    expect(calls[0]).toEqual({ method: 'deleteMessage', body: { chat_id: chat.id, message_id: 40 } });
    expect(readDetails).toHaveBeenCalledTimes(2);
    expect(bookings()).toEqual([]);
    expect(privateMessages()).toEqual([expect.objectContaining({
      text: expect.stringContaining('No booking added'),
      ephemeral_message_parameters: { receiver_user_id: from.id },
    })]);
  });

  it('leaves other members, other groups and unverified bot mentions alone', async () => {
    env.OWNER_USER_ID = String(from.id);
    for (const overrides of [{ from: member }, { chat: { ...chat, id: -44 } },
      { caption: '/book@OtherBot' }, { caption: '/scan@OtherBot' }]) {
      await handleUpdate(env, { message: { ...photoCommand, caption: undefined, ...overrides } });
    }
    expect(calls.map(c => c.method)).toEqual(['getMe']);
    expect(env.AI.run).not.toHaveBeenCalled();
  });

  it('warns privately on a failed bot lookup without taking another bot’s upload', async () => {
    env.MINI_APP_URL = 'https://t.me/testbot/app';
    await handleUpdate(env, { message: { ...photoCommand, caption: '/book@OtherBot' } });
    expect(privateMessages()).toHaveLength(0);
    await handleUpdate(env, { message: { ...photoCommand, caption: '/book@TestBot' } });
    expect(privateMessages()).toHaveLength(1);
    expect(privateMessages()[0].text).toContain('photo may still be visible');
    expect(calls.some(c => c.method === 'deleteMessage')).toBe(false);
    expect(env.AI.run).not.toHaveBeenCalled();
  });

  it('warns about a failed removal, queues a retry and reports the recognition failure', async () => {
    env.OWNER_USER_ID = String(from.id);
    env.AI.run.mockRejectedValue(new Error('AI unavailable'));
    const send = globalThis.fetch;
    vi.stubGlobal('fetch', async (url, init) => url.endsWith('/deleteMessage')
      ? Response.json({ ok: false, error_code: 503 }) : send(url, init));
    await handleUpdate(env, { message: { ...photoCommand, caption: undefined } });
    expect(bookings()).toEqual([]);
    expect(privateMessages().map(m => m.text)).toEqual(expect.arrayContaining([
      expect.stringContaining('could not confirm removal'), expect.stringContaining('No booking added'),
    ]));
    expect(sql.prepare('SELECT message_id FROM sent_messages WHERE is_ephemeral = 0').all())
      .toEqual([{ message_id: photoCommand.message_id }]);
    vi.stubGlobal('fetch', send);
    await runMaintenance(env, Date.now() + 60000);
    expect(calls).toContainEqual({ method: 'deleteMessage',
      body: { chat_id: chat.id, message_id: photoCommand.message_id } });
  });

  it('checks current admin permissions even after listing in the same millisecond', async () => {
    await handleUpdate(env, { message: photoCommand });
    await screenshotList(admin);
    const send = globalThis.fetch;
    vi.stubGlobal('fetch', async (url, init) => url.endsWith('/getChatMember')
      ? Response.json({ ok: true, result: { status: 'member' } }) : send(url, init));
    await tap(admin, 'sb:screenshot:1');
    expect(calls.some(c => c.method === 'sendPhoto')).toBe(false);
    expect(calls.at(-1).body.show_alert).toBe(true);
  });

  it('never falls back to the group when the bot cannot message the viewer', async () => {
    await handleUpdate(env, { message: photoCommand });
    const send = globalThis.fetch;
    calls = [];
    const targets = [];
    vi.stubGlobal('fetch', async (url, init) => {
      if (!url.endsWith('/sendPhoto')) return send(url, init);
      targets.push(init.body.get('chat_id'));
      return Response.json({ ok: false, error_code: 403 });
    });
    await tap(from, 'sb:screenshot:1');
    expect(targets).toEqual([null]);
    expect(calls.at(-1).body.show_alert).toBe(true);
  });

  it('dismisses only the tapped private copy and expires the remaining copy and crop at court end', async () => {
    await handleUpdate(env, { message: photoCommand });
    const end = bookings()[0].ends_at;
    await tap(from, 'sb:screenshot:1');
    await tap(admin, 'sb:screenshot:1');
    const views = () => sql.prepare('SELECT * FROM sent_messages WHERE is_ephemeral = 1 AND booking_id = 1 ORDER BY id').all();
    expect(views().map(v => v.delete_after)).toEqual([end, end]);
    const [first, second] = views();
    const button = calls.find(c => c.method === 'sendPhoto').body.reply_markup.inline_keyboard[0][0];
    expect(button.text).toContain('OK');
    await handleUpdate(env, { callback_query: { id: 'dismiss', data: button.callback_data, from,
      message: { chat, ephemeral_message_id: first.message_id } } });
    expect(views()).toEqual([second]);
    expect(sql.prepare('SELECT count(*) AS n FROM booking_screenshot_crops').get().n).toBe(1);
    vi.spyOn(Date, 'now').mockReturnValue(end);
    await runMaintenance(env, end);
    expect(calls).toContainEqual({ method: 'deleteEphemeralMessage', body: {
      chat_id: chat.id, receiver_user_id: admin.id, ephemeral_message_id: second.message_id,
    } });
    expect(views()).toEqual([]);
    expect(sql.prepare('SELECT * FROM booking_screenshot_crops').all()).toEqual([]);
  });

  it('expires private views and crops after a group leaves the allowlist without billing it', async () => {
    await handleUpdate(env, { message: photoCommand });
    expect(privateMessages().at(-1).text).toContain('Court 2 booked');
    await tap(from, 'sb:screenshot:1');
    const end = bookings()[0].ends_at;
    env.ALLOWED_CHATS = '-555';
    vi.spyOn(Date, 'now').mockReturnValue(end);
    await runMaintenance(env, end);
    expect(bookings()[0].screenshot_file_id).toBeNull();
    expect(sql.prepare('SELECT * FROM booking_screenshot_crops').all()).toEqual([]);
    expect(calls.some(c => c.method === 'deleteEphemeralMessage' && c.body.chat_id === chat.id)).toBe(true);
  });

  it('requires explicit review without an image if the layout is unknown', async () => {
    const send = globalThis.fetch;
    vi.stubGlobal('fetch', (url,init) => url.includes('/file/bot')
      ? new Response(Uint8Array.of(255,216,255)) : send(url,init));
    await handleUpdate(env, { message: photoCommand });
    expect(bookings()).toEqual([]);
    expect(privateMessages().at(-1).text).toContain('No screenshot could be saved');
    await tap(from, 'bw:1:y');
    expect(bookings()[0].screenshot_file_id).toBeNull();
    await tap(from, 'sb:screenshot:1');
    expect(calls.some(c => c.method === 'sendPhoto')).toBe(false);
  });

  it('detaches the old screenshot when the court changes', async () => {
    await handleUpdate(env, { message: photoCommand });
    const [b] = bookings();
    await updateBooking(env, chat.id, 1, { court: '4', startsAt: b.starts_at,
      endsAt: b.ends_at, reminderAt: b.starts_at - 3600000 }, from);
    expect(bookings()[0]).toMatchObject({ court: '4', screenshot_file_id: null,
      screenshot_kind: null, screenshot_chat_id: null });
    await tap(from, 'sb:screenshot:1');
    expect(calls.some(c => c.method === 'sendPhoto')).toBe(false);
  });

  it('does not download photos without a /book caption or from outside allowed groups', async () => {
    await handleUpdate(env, { message: { ...photoCommand, caption: 'Our receipt' } });
    await handleUpdate(env, { message: { ...photoCommand, chat: { ...chat, id: -44 } } });
    expect(bookings()).toEqual([]);
    expect(calls).toEqual([]);
    expect(env.AI.run).not.toHaveBeenCalled();
  });
});
