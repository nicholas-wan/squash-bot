import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { updateBoard } from '../src/bookings.js';
import { updatePinnedMessage } from '../src/settings.js';
import { d1, schemaDb } from './d1.js';

// The cron and a webhook run in separate Workers, so serializedRedraw, which
// orders redraws within one isolate, cannot keep them apart. These tests play
// the second Worker by hand: a stale read passed in, or a change landing in
// the database while this Worker's Telegram call is in flight.

const CHAT = -123;
const HOUR = 3600000;
let sql, env, alive, pinned, nextId, during;

// A small Telegram: which messages exist, which are pinned. `during(method,
// body)` runs once per call before Telegram answers, standing in for the other
// Worker's write landing mid-redraw.
beforeEach(() => {
  sql = schemaDb();
  env = { BOT_TOKEN: 'test', ALLOWED_CHATS: String(CHAT), DB: d1(sql) };
  alive = new Set();
  pinned = new Set();
  nextId = 100;
  during = null;
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    const method = String(url).split('/').pop();
    const body = JSON.parse(init.body);
    if (during) await during(method, body);
    let answer = { ok: true, result: true };
    if (method === 'sendMessage') {
      const id = ++nextId;
      alive.add(id);
      answer = { ok: true, result: { message_id: id } };
    } else if (method === 'pinChatMessage') {
      pinned.add(body.message_id);
    } else if (method === 'unpinChatMessage') {
      pinned.delete(body.message_id);
    } else if (method === 'deleteMessage') {
      answer = alive.delete(body.message_id)
        ? { ok: true, result: true }
        : { ok: false, description: 'Bad Request: message to delete not found' };
      pinned.delete(body.message_id);
    } else if (method === 'editMessageText') {
      answer = alive.has(body.message_id)
        ? { ok: true, result: { message_id: body.message_id } }
        : { ok: false, description: 'Bad Request: message to edit not found' };
    }
    return new Response(JSON.stringify(answer), { headers: { 'Content-Type': 'application/json' } });
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  sql.close();
});

const boardId = () => sql.prepare('SELECT board_message_id FROM settings WHERE chat_id = ?').get(CHAT)
  ?.board_message_id ?? null;
const redrawQueued = () => sql.prepare('SELECT board FROM pending_refreshes WHERE chat_id = ?').get(CHAT)
  ?.board === 1;

function pinBoard(id) {
  alive.add(id);
  pinned.add(id);
  sql.prepare('INSERT INTO settings (chat_id, board_message_id) VALUES (?, ?)').run(CHAT, id);
}

function addCourt(id = 3) {
  const startsAt = Date.now() + 2 * 24 * HOUR;
  sql.prepare(`INSERT INTO bookings (id, chat_id, court, starts_at, ends_at, reminder_at,
    pre_reminder_at, created_at) VALUES (?, ?, '4', ?, ?, ?, ?, ?)`)
    .run(id, CHAT, startsAt, startsAt + HOUR, startsAt - 10 * HOUR, startsAt - 2 * HOUR, Date.now());
}

const pin = (html, options) => updatePinnedMessage(
  env, CHAT, 'board_message_id', html, null, 'court board', options);

describe('two Workers drawing the board at once', () => {
  it('leaves one board pinned when both post the first one', async () => {
    // Both found no board before either had recorded one.
    const first = await pin('<b>courts</b>', { existing: null });
    const second = await pin('<b>courts</b>', { existing: null });
    expect(second).toBe(first);
    expect(boardId()).toBe(first);
    expect([...pinned]).toEqual([first]);
    // The copy that stays may show the older reading.
    expect(redrawQueued()).toBe(true);
  });

  it('does not forget a board the other pinned while this one took the old one down', async () => {
    pinBoard(55);
    // Somebody deleted the board. One Worker replaces it...
    alive.delete(55);
    pinned.delete(55);
    const replacement = await pin('<b>courts</b>');
    // ...while the other, from a read that still had 55 and no courts, takes
    // 55 down. Forgetting the replacement left it pinned beside the next one.
    await pin(null, { existing: { board_message_id: 55, tab_message_id: null } });
    expect(boardId()).toBe(replacement);
    await pin('<b>courts again</b>');
    expect([...pinned]).toEqual([replacement]);
  });

  it('redraws a board taken down while a court was being booked', async () => {
    pinBoard(55);
    // This redraw read no courts; a booking lands before its delete does.
    during = async (method) => {
      if (method !== 'deleteMessage') return;
      during = null;
      addCourt();
    };
    await updateBoard(env, CHAT);
    expect(boardId()).toBeNull();
    expect(redrawQueued()).toBe(true);
    // Maintenance's redraw puts the board back.
    await updateBoard(env, CHAT);
    expect(boardId()).not.toBeNull();
    expect([...pinned]).toEqual([boardId()]);
  });

  it('redraws when an older drawing lands after a newer one', async () => {
    addCourt();
    pinBoard(55);
    // A second court is saved, and its own redraw finished, while this one's
    // edit from the older read is still on its way.
    during = async (method, body) => {
      if (method !== 'editMessageText' || body.message_id !== 55) return;
      during = null;
      addCourt(4);
    };
    await updateBoard(env, CHAT);
    expect(redrawQueued()).toBe(true);
  });

  it('queues nothing when the board drawn is still current', async () => {
    addCourt();
    pinBoard(55);
    await updateBoard(env, CHAT);
    expect(boardId()).toBe(55);
    expect(redrawQueued()).toBe(false);
  });
});
