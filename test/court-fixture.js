import { d1, schemaDb } from './d1.js';

// Real transactional state for court callbacks, including Undo and the notice
// outbox. Query tracking remains available for assertions about guarded writes.
export function courtFixture({ chatId = -123456789, id = 3, capacity = 3,
  players = [], known = [] } = {}) {
  const sql = schemaDb();
  const now = Date.now(), startsAt = now + 3 * 86400000;
  sql.prepare(`INSERT INTO bookings
    (id, chat_id, court, starts_at, ends_at, reminder_at, pre_reminder_at, capacity, created_at)
    VALUES (?, ?, '4', ?, ?, ?, ?, ?, ?)`)
    .run(id, chatId, startsAt, startsAt + 3600000, startsAt - 10 * 3600000,
      startsAt - 2 * 3600000, capacity, now);
  sql.prepare('INSERT INTO settings (chat_id, tz, board_message_id) VALUES (?, ?, ?)')
    .run(chatId, 'Asia/Singapore', 55);
  for (const player of players) {
    sql.prepare(`INSERT INTO booking_players
      (id, booking_id, chat_id, user_id, slug, name, heads, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(player.id || null, id, chatId, player.user_id ?? null, player.slug,
        player.name, player.heads || 1, now);
  }
  for (const player of known) {
    sql.prepare(`INSERT INTO ledger (chat_id, slug, user_id, name, amount_cents, reason, created_at)
      VALUES (?, ?, ?, ?, 0, 'Known player', ?)`)
      .run(chatId, player.slug, player.user_id, player.name, now);
  }
  const real = d1(sql), queries = [], binds = [];
  const wrap = (statement) => ({ ...statement,
    bind: (...args) => { binds.push({ query: statement.query, args }); return wrap(statement.bind(...args)); },
  });
  const DB = { ...real, prepare(query) { queries.push(query); return wrap(real.prepare(query)); } };
  return { sql, DB, queries, binds, booking: sql.prepare('SELECT * FROM bookings WHERE id = ?').get(id) };
}
