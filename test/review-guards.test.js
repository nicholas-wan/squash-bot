import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { boardHtml, runMaintenance } from '../src/bookings.js';
import { signInitData } from '../src/miniapp-auth.js';
import { bookingFromDraft } from '../src/parser.js';
import worker, { handleUpdate } from '../src/index.js';
import { adminAddPlayer, clearAdminCache, rememberPlayer, removeBookingPlayer, togglePlusOne } from '../src/players.js';
import { d1, schemaDb } from './d1.js';

// Guards that every other suite took for granted: removing any one of them
// left the whole suite green (review, 16 Dec 2026).

const now = Date.UTC(2026, 8, 10); // Thu 10 Sep 2026, 8am SGT
const GROUP = -123;
const STARTER = { id: 5, first_name: 'Bob', username: 'bob' };
const OTHER = { id: 6, first_name: 'Mel', username: 'mel' };

let sql, env, requests;

beforeEach(() => {
  vi.useFakeTimers({ now, toFake: ['Date'] });
  clearAdminCache();
  sql = schemaDb();
  env = { BOT_TOKEN: '42:test', ALLOWED_CHATS: String(GROUP), WEBHOOK_SECRET: 'hook-secret', DB: d1(sql) };
  requests = [];
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    const method = String(url).split('/').at(-1);
    const body = JSON.parse(init.body);
    requests.push({ method, body });
    if (method === 'getChatMember') return Response.json({ ok: true, result: { status: 'member' } });
    if (method === 'sendMessage') {
      return Response.json({ ok: true, result: body.ephemeral_message_parameters ? { ephemeral_message_id: 900 } : { message_id: 900 } });
    }
    return Response.json({ ok: true, result: true });
  }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  sql.close();
});

const update = {
  update_id: 4242,
  message: { message_id: 1, from: STARTER, chat: { id: GROUP, type: 'supergroup' }, text: '/courts' },
};

it.each([
  ['no secret header', {}],
  ['a wrong secret', { 'X-Telegram-Bot-Api-Secret-Token': 'guess' }],
  ['a prefix of the secret', { 'X-Telegram-Bot-Api-Secret-Token': 'hook' }],
  ['an empty secret', { 'X-Telegram-Bot-Api-Secret-Token': '' }],
])('refuses a webhook call with %s and does nothing with it', async (_, headers) => {
  const waits = [];
  const response = await worker.fetch(new Request('https://bot.test/webhook', {
    method: 'POST', headers, body: JSON.stringify(update),
  }), env, { waitUntil: (promise) => waits.push(promise) });
  await Promise.all(waits);
  expect(response.status).toBe(403);
  expect(requests).toEqual([]);
  expect(sql.prepare('SELECT COUNT(*) AS n FROM processed_updates').get().n).toBe(0);
  expect(sql.prepare('SELECT COUNT(*) AS n FROM ledger_identity_aliases').get().n).toBe(0);
});

// An empty secret matched an empty header until the unset case was refused
// outright, so both are tried.
it.each([
  ['unset', undefined, 'undefined'],
  ['empty', '', ''],
])('refuses every webhook call while WEBHOOK_SECRET is %s', async (_, secret, header) => {
  if (secret === undefined) delete env.WEBHOOK_SECRET; else env.WEBHOOK_SECRET = secret;
  const response = await worker.fetch(new Request('https://bot.test/webhook', {
    method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': header }, body: JSON.stringify(update),
  }), env, { waitUntil: () => {} });
  expect(response.status).toBe(403);
  expect(requests).toEqual([]);
});

// Group booking forms are ephemeral, but Telegram never checks callback data
// against the keyboard it drew, and draft ids are sequential.
it('refuses a booking-form tap from anybody but the person who opened it', async () => {
  const payload = {
    operation: 'add', bookingId: null, sourceText: 'tmr c4 9pm',
    date: { y: 2026, mo: 9, d: 11 }, court: '4', start: { h: 21, mi: 0 }, end: null,
    dateChoices: [], courtChoices: [], timeChoices: [], issues: [], conflicts: [],
  };
  sql.prepare(`INSERT INTO booking_drafts
    (id, chat_id, user_id, user_name, source_text, payload, wizard_message_id, wizard_ephemeral, created_at)
    VALUES (1, ?, ?, '@bob', 'tmr c4 9pm', ?, 77, 1, ?)`)
    .run(GROUP, STARTER.id, JSON.stringify(payload), now);
  for (const data of ['bw:1:y', 'bw:1:o', 'bw:1:n', 'bw:1:x:c']) {
    await handleUpdate(env, { callback_query: {
      id: `cb-${data}`, from: OTHER, data,
      message: { chat: { id: GROUP, type: 'supergroup' }, message_id: 0, ephemeral_message_id: 77 },
    } });
  }
  const answers = requests.filter((r) => r.method === 'answerCallbackQuery');
  expect(answers).toHaveLength(4);
  for (const answer of answers) {
    expect(answer.body.text).toBe('Only the person who started this booking can use these buttons.');
    expect(answer.body.show_alert).toBe(true);
  }
  expect(sql.prepare('SELECT COUNT(*) AS n FROM bookings').get().n).toBe(0);
  const draft = sql.prepare('SELECT payload, pending_field FROM booking_drafts WHERE id = 1').get();
  expect(JSON.parse(draft.payload)).toEqual(payload);
  expect(draft.pending_field).toBeNull();
  expect(requests.some((r) => /^edit|^delete/.test(r.method))).toBe(false);
});

describe('Mini App request bodies', () => {
  const signedAuth = async () => {
    const signed = {
      auth_date: String(Math.floor(Date.now() / 1000)),
      start_param: `g${GROUP}`,
      user: JSON.stringify({ id: STARTER.id, username: STARTER.username, first_name: STARTER.first_name }),
    };
    signed.hash = await signInitData(env.BOT_TOKEN, signed);
    return `tma ${new URLSearchParams(signed).toString()}`;
  };
  const post = async (path, body, headers = {}) => worker.fetch(new Request(`https://bot.test/api/app/${path}`, {
    method: 'POST', headers: { Authorization: await signedAuth(), 'Content-Type': 'application/json', ...headers }, body,
  }), env, { waitUntil: () => {} });

  it.each(['null', '"join"', '[1,2]', '7'])('answers a JSON %s body without failing', async (body) => {
    const response = await post('court/1/join', body);
    expect(response.status).toBeLessThan(500);
    expect((await response.json()).ok).toBe(false);
  });

  // The body here is tiny; only its declared length is over the limit, so a
  // version that read the body first would let it through.
  it('refuses a body declared over 16 KB before reading it or asking Telegram anything', async () => {
    const response = await post('court/1/join', '{}', { 'Content-Length': '20000' });
    expect(response.status).toBe(413);
    expect(requests).toEqual([]);
  });

  it('refuses a body over 16 KB that arrives without a length', async () => {
    const response = await post('court/1/join', JSON.stringify({ court: 'x'.repeat(20000) }));
    expect(response.status).toBe(413);
    expect((await response.json()).message).toBe('That request is too large.');
  });

  // A streamed body has no length to refuse up front. It used to be read to
  // the end, however long, before anyone's membership was checked.
  it('stops reading a streamed body once it passes 16 KB', async () => {
    let pulled = 0;
    const chunk = new TextEncoder().encode('x'.repeat(1024));
    const body = new ReadableStream({
      pull(controller) {
        pulled++;
        if (pulled > 2048) controller.close(); else controller.enqueue(chunk);
      },
    });
    const response = await worker.fetch(new Request('https://bot.test/api/app/court/1/join', {
      method: 'POST', body, duplex: 'half',
      headers: { Authorization: await signedAuth(), 'Content-Type': 'application/json' },
    }), env, { waitUntil: () => {} });
    expect(response.status).toBe(413);
    expect(pulled).toBeLessThan(64);
  });

  // 6,000 characters, but three bytes each.
  it('counts a body over 16 KB in bytes, not characters', async () => {
    const response = await post('court/1/join', JSON.stringify({ court: '\u20ac'.repeat(6000) }));
    expect(response.status).toBe(413);
  });
});

// A /debt preview nobody confirms can no longer be confirmed after a day, but
// its row (a name, an amount and the reason) used to stay until somebody typed
// the next /debt, which could be never.
it('clears /debt drafts over a day old on the scheduled maintenance pass', async () => {
  const insert = sql.prepare(`INSERT INTO debt_drafts
    (chat_id, actor_id, slug, user_id, name, amount_cents, reason, created_at)
    VALUES (?, 1, 'u6', 6, 'Mel', 500, 'ball', ?)`);
  insert.run(GROUP, now - 25 * 3600000);
  insert.run(GROUP, now - 3600000);
  const waits = [];
  await worker.scheduled({}, env, { waitUntil: (promise) => waits.push(promise) });
  await Promise.all(waits);
  expect(sql.prepare('SELECT created_at FROM debt_drafts').all()).toEqual([{ created_at: now - 3600000 }]);
});

// An admin can change a roster until the court ends, and the court is charged
// to whoever is on it then. The end was checked in a read before the write, so
// a change racing the end could land after the charge (the admin was told it
// worked) or seat somebody on a booking already swept away.
describe('admin roster changes as the court ends', () => {
  function courtEndsBefore(write) {
    const db = d1(sql);
    const prepare = db.prepare.bind(db);
    db.prepare = (query) => {
      if (write.test(query)) sql.prepare('UPDATE bookings SET ends_at = ? WHERE id = 1').run(now - 1);
      return prepare(query);
    };
    return { ...env, DB: db };
  }

  beforeEach(() => {
    sql.prepare(`INSERT INTO bookings (id,chat_id,court,capacity,starts_at,ends_at,reminder_at,pre_reminder_at,created_at)
      VALUES (1,?,'4',5,?,?,?,?,?)`).run(GROUP, now - 1800000, now + 1800000, now - 7200000, now - 7200000, now - 86400000);
    sql.prepare(`INSERT INTO booking_players (id,booking_id,chat_id,user_id,slug,name,heads,created_at)
      VALUES (10,1,?,5,'u5','Bob',1,?), (11,1,?,6,'u6','Mel',2,?)`).run(GROUP, now - 3600000, GROUP, now - 3600000);
  });

  const heads = (id) => sql.prepare('SELECT heads FROM booking_players WHERE id = ?').get(id)?.heads;

  it('does not take somebody off once the court has ended', async () => {
    const late = courtEndsBefore(/^DELETE FROM booking_players WHERE id/);
    expect(await removeBookingPlayer(late, GROUP, 1, 10)).toBeNull();
    expect(heads(10)).toBe(1);
  });

  it('does not seat somebody once the court has ended', async () => {
    const late = courtEndsBefore(/INSERT OR IGNORE INTO booking_players/);
    const result = await adminAddPlayer(late, GROUP, 1, { slug: 'u7', user_id: 7, name: 'Ann' }, 5);
    expect(result.status).toBe('gone');
    expect(sql.prepare("SELECT count(*) AS n FROM booking_players WHERE slug = 'u7'").get().n).toBe(0);
  });

  it.each([[10, true, 1], [11, false, 2]])('does not flip a +1 once the court has ended (row %i)', async (row, want, before) => {
    const late = courtEndsBefore(/^UPDATE booking_players SET heads/);
    expect((await togglePlusOne(late, GROUP, 1, row, want)).status).toBe('gone');
    expect(heads(row)).toBe(before);
  });
});

// Singapore keeps one offset all year, but DEFAULT_TIMEZONE can name a zone
// that changes its clocks. A local day is then 23 or 25 hours long, and day
// arithmetic done in fixed 24-hour steps lands an hour out.
describe('a time zone with daylight saving', () => {
  const tz = 'Europe/London';
  const draft = (d, mo) => ({ date: { y: 2026, mo, d }, court: '4', start: { h: 7, mi: 0 } });

  it.each([
    ['clocks go forward', 29, 3, Date.UTC(2026, 2, 28, 20)], // 8pm GMT, Sat 28 Mar
    ['clocks go back', 25, 10, Date.UTC(2026, 9, 24, 19)], // 8pm BST, Sat 24 Oct
  ])('reminds an early court at 8pm the evening before when the %s', (_, d, mo, eightPm) => {
    expect(bookingFromDraft(draft(d, mo), Date.UTC(2026, 0, 1), tz).reminderAt).toBe(eightPm);
  });

  it('calls a court tomorrow late on the evening before the clocks go forward', async () => {
    const late = Date.UTC(2026, 2, 28, 23, 30); // 11:30pm GMT, Sat 28 Mar
    vi.setSystemTime(late);
    const starts = Date.UTC(2026, 2, 29, 9); // 10am BST, Sun 29 Mar
    sql.prepare(`INSERT INTO bookings (id,chat_id,court,starts_at,ends_at,reminder_at,pre_reminder_at,created_at)
      VALUES (1,?,'4',?,?,?,?,?)`).run(GROUP, starts, starts + 3600000, starts - 3600000, starts - 7200000, late - 3600000);
    const html = await boardHtml({ ...env, DEFAULT_TIMEZONE: tz }, GROUP, late);
    expect(html).toContain('Tomorrow · ');
  });
});

// A court charged to an @handle that has no account id yet is queued for the
// monthly notice under that handle. The person's first post moves the
// handle's charges to their id before the notice is looked up, and the notice
// then found no balance under the handle, called it settled and never sent.
describe('a monthly tab notice queued under an @handle', () => {
  const december = Date.UTC(2026, 11, 1, 1, 5); // Tue 1 Dec 2026, 9:05am SGT
  let owned;
  const post = (id, text) => handleUpdate(owned, { update_id: id, message: {
    message_id: id, from: { id: 77, first_name: 'Dave', username: 'dave' },
    chat: { id: GROUP, type: 'supergroup' }, text,
  } });
  const notices = () => requests.filter((r) => r.method === 'sendMessage' && /Your squash tab/.test(r.body.text));

  beforeEach(async () => {
    vi.setSystemTime(december);
    sql.prepare(`INSERT INTO ledger (chat_id, slug, user_id, name, amount_cents, booking_id, reason, created_at)
      VALUES (?, '@dave', NULL, '@dave', 2500, 1, 'Court 4 · 20 Nov', ?)`).run(GROUP, december - 10 * 86400000);
    owned = { ...env, OWNER: '@owner' };
    await runMaintenance(owned, december);
    expect(sql.prepare('SELECT slug, status FROM monthly_notice_deliveries').all())
      .toEqual([expect.objectContaining({ slug: '@dave', status: 'pending' })]);
    requests.length = 0;
    vi.setSystemTime(december + 60000);
  });

  it('reaches them on their first post, once their charges move to their id', async () => {
    await post(5, 'see you tonight');
    expect(notices()).toHaveLength(1);
    expect(notices()[0].body.text).toContain('25');
    expect(sql.prepare('SELECT status, last_error FROM monthly_notice_deliveries').get())
      .toEqual({ status: 'delivered', last_error: null });
  });

  it('asks once when the month is queued under their id as well', async () => {
    sql.prepare(`INSERT INTO monthly_notice_deliveries (chat_id, month, slug, status, last_attempt_at)
      SELECT chat_id, month, 'u77', 'pending', last_attempt_at FROM monthly_notice_deliveries`).run();
    await post(5, 'see you tonight');
    await post(6, 'on my way');
    expect(notices()).toHaveLength(1);
    expect(sql.prepare("SELECT count(*) AS n FROM monthly_notice_deliveries WHERE status != 'delivered'").get().n).toBe(0);
  });
});

// A notice that Telegram kept refusing stays queued for the person's next
// post. The next month's notice, sent without waiting for a post, covered the
// same balance but left that older one queued: a second ask.
it('drops an older queued month once a later tab notice has gone out', async () => {
  const october = Date.UTC(2026, 9, 7, 1, 5); // Wed 7 Oct 2026, 9:05am SGT
  vi.setSystemTime(october);
  sql.prepare(`INSERT INTO ledger (chat_id, slug, user_id, name, amount_cents, booking_id, reason, created_at)
    VALUES (?, 'u77', 77, 'Dave', 2500, 1, 'Court 4 · 20 Sep', ?)`).run(GROUP, october - 17 * 86400000);
  const queue = sql.prepare(`INSERT INTO monthly_notice_deliveries (chat_id, month, slug, status, last_attempt_at, last_error)
    VALUES (?, ?, 'u77', 'pending', ?, ?)`);
  queue.run(GROUP, '2026-9', october - 30 * 86400000, 'Telegram delivery failed');
  queue.run(GROUP, '2026-10', october - 6 * 86400000, null);
  const owned = { ...env, OWNER: '@owner' };
  await runMaintenance(owned, october);
  await handleUpdate(owned, { update_id: 9, message: {
    message_id: 9, from: { id: 77, first_name: 'Dave' }, chat: { id: GROUP, type: 'supergroup' }, text: 'morning',
  } });
  expect(requests.filter((r) => r.method === 'sendMessage' && /Your squash tab/.test(r.body.text))).toHaveLength(1);
  expect(sql.prepare("SELECT count(*) AS n FROM monthly_notice_deliveries WHERE status != 'delivered'").get().n).toBe(0);
});

// One person can sit on a court under two spellings, an old one and their
// handle, and the old row is deleted when the two are merged. A +1 on it
// went with it, so their friend's share fell on everyone else.
it('keeps a +1 when two spellings of one player on a court are merged', async () => {
  sql.prepare(`INSERT INTO bookings (id,chat_id,court,starts_at,ends_at,reminder_at,pre_reminder_at,created_at)
    VALUES (1,?,'4',?,?,?,?,?)`).run(GROUP, now + 3600000, now + 7200000, now - 3600000, now - 3600000, now - 86400000);
  sql.prepare(`INSERT INTO booking_players (booking_id,chat_id,user_id,slug,name,heads,created_at)
    VALUES (1,?,77,'u77','Dave',2,?), (1,?,77,'@dave','@dave',1,?)`).run(GROUP, now - 7200000, GROUP, now - 3600000);
  await rememberPlayer(env, { id: 77, first_name: 'Dave', username: 'dave' });
  expect(sql.prepare('SELECT slug, heads FROM booking_players').all()).toEqual([{ slug: '@dave', heads: 2 }]);
});

// Midnight reads as 0:00, which was refused as finishing before the start
// rather than after the courts close.
it('says the courts close at 10pm for a booking that runs to midnight', () => {
  expect(() => bookingFromDraft({ date: { y: 2026, mo: 9, d: 11 }, court: '4',
    start: { h: 21, mi: 0 }, end: { h: 0, mi: 0 } }, now))
    .toThrow('Courts close at 10pm. Choose an earlier finish time.');
});
