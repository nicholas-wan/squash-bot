import { dataChatId } from './scope.js';
import { telegram } from './telegram.js';
import { captureSlotMove } from './slot-undo.js';
import { captureActorMutation } from './private-notices.js';

export const DEFAULT_CAPACITY = 3;
export const MAX_CAPACITY = 12;
export class RosterCapacityError extends Error {}

const ADMIN_CACHE_TTL_MS = 3 * 60 * 1000;
const MAX_ADMIN_CACHE_ENTRIES = 512;
const adminCache = new Map();

// Telegram is authoritative, but admin checks sit in front of nearly every
// management panel. A short cache removes a network round trip while keeping a
// role change bounded.
export function clearAdminCache() {
  adminCache.clear();
}

// Somebody left, joined, was kicked, promoted or demoted: whatever this
// isolate remembered about them is wrong now. Only this isolate hears it,
// which is why a write also re-asks an answer older than ROLE_FRESH_MS.
export function forgetRole(chatId, userId) {
  adminCache.delete(`${chatId}:${userId}`);
}

// How old a remembered role may be before a write asks Telegram again. A
// leave lands on whichever isolate Telegram's webhook reached, so another
// one can still hold "member" for up to the full cache life; a write is
// where that matters, and half a minute bounds it.
export const ROLE_FRESH_MS = 30 * 1000;

// getChatMember sits in front of every Mini App screen, so it is bounded far
// tighter than other Telegram calls: past this the page is told to retry.
const ROLE_TIMEOUT_MS = 4 * 1000;

// A player's stable key. Telegram usernames are how this group refers to each
// other and are the only identity a config file can name, so they win; a numeric
// id is the fallback for anyone without one. Keying on the id instead would
// split "@dodgerblueee seeded from config" and "@dodgerblueee who tapped join"
// into two people on the same court.
export function identity(from) {
  // Telegram usernames are case-insensitive, so the slug is lowercased to match
  // however someone types it. The display name keeps the casing they chose.
  const handle = from && from.username ? String(from.username).replace(/^@/, '') : null;
  const username = handle ? handle.toLowerCase() : null;
  const userId = (from && from.id) || null;
  const name = handle ? `@${handle}` : ((from && from.first_name) || 'Player');
  return {
    userId, username, name,
    slug: username ? `@${username}` : (userId ? `u${userId}` : `n${name.toLowerCase()}`),
  };
}

export function playerName(from) {
  return identity(from).name;
}

// Usernames are mutable and may be reassigned by Telegram. Once a stored row
// carries a numeric id, only that id proves ownership; matching the current
// username as well would let the next holder of an old handle inherit a roster.
// A slug is used only for legacy/config-seeded rows which have never been tied
// to an account.
export function matchesPlayer(player, from) {
  if (!player || !from) return false;
  const who = identity(from);
  if (player.user_id) {
    return Boolean(who.userId && Number(player.user_id) === Number(who.userId));
  }
  return player.slug === who.slug;
}

// Accepts "@username", a numeric id, "id:Name", or a bare name.
function parsePlayer(entry) {
  const raw = String(entry).trim();
  if (raw.startsWith('@')) return identity({ username: raw });
  if (/^\d+$/.test(raw)) return identity({ id: Number(raw) });
  const separator = raw.indexOf(':');
  if (separator !== -1 && /^\d+$/.test(raw.slice(0, separator).trim())) {
    const userId = Number(raw.slice(0, separator).trim());
    const label = raw.slice(separator + 1).trim();
    // `id:@handle` carries both halves of the same Telegram identity. Keep the
    // handle as the slug used by live Telegram updates and retain the numeric
    // id as the authoritative ownership check. A plain `id:Name` remains the
    // legacy no-username form below.
    if (label.startsWith('@')) return identity({ id: userId, username: label });
    return identity({
      id: userId,
      first_name: label || 'Player',
    });
  }
  return identity({ first_name: raw });
}

// OWNER names the organiser the way the group does, by handle. A handle is
// mutable and can be claimed by somebody else once it is given up, so
// OWNER_USER_ID pins that name to the one account: set both and the identity
// keeps its slug but carries the id too, which is what survives a rename.
// OWNER_USER_ID alone is still read as OWNER, the older spelling.
export function ownerIdentity(env) {
  const raw = String((env && (env.OWNER || env.OWNER_USER_ID)) || '').trim();
  if (!raw) return null;
  const owner = parsePlayer(raw);
  // A bare id or "id:Name" already carries its own id; nothing to pin.
  if (owner.userId) return owner;
  const pinned = Number(String((env && env.OWNER_USER_ID) || '').trim());
  return Number.isFinite(pinned) && pinned > 0 ? { ...owner, userId: pinned } : owner;
}

export function ownerName(env) {
  const configured = String((env && env.OWNER_NAME) || '').trim();
  if (configured) return configured;
  const owner = ownerIdentity(env);
  return owner ? owner.name : 'the organiser';
}

// Players added to every new booking.
export function defaultPlayers(env) {
  return String((env && env.DEFAULT_PLAYERS) || '').split(',')
    .map((entry) => entry.trim()).filter(Boolean).map(parsePlayer);
}

// Players who are never charged but are not added to every booking either.
// DEFAULT_PLAYERS covers the household; this covers anyone else who plays free.
export function unbilledPlayers(env) {
  return String((env && env.UNBILLED_PLAYERS) || '').split(',')
    .map((entry) => entry.trim()).filter(Boolean).map(parsePlayer);
}

// Nobody in this set reaches the tab: the organiser pays the court, and the
// household and anyone listed as unbilled play on it for free.
export function householdSlugs(env) {
  const slugs = new Set(defaultPlayers(env).map((player) => player.slug));
  for (const player of unbilledPlayers(env)) slugs.add(player.slug);
  const owner = ownerIdentity(env);
  if (owner) slugs.add(owner.slug);
  return slugs;
}

// Match by account when both IDs are known. A reassigned handle
// cannot give another account the same billing exemption.
export function isHouseholdPlayer(env, player) {
  if (!player) return false;
  const userId = Number(player.user_id || player.userId);
  return [ownerIdentity(env), ...defaultPlayers(env), ...unbilledPlayers(env)]
    .some(entry => entry && (entry.userId && userId
      ? Number(entry.userId) === userId : entry.slug === player.slug));
}

export function defaultCapacity(env) {
  const configured = Number(String((env && env.DEFAULT_CAPACITY) || '').trim());
  return Number.isFinite(configured) && configured > 0
    ? Math.min(configured, MAX_CAPACITY) : DEFAULT_CAPACITY;
}

// Once OWNER_USER_ID pins the organiser to an account, the handle stops
// counting: a username can be given up and claimed by somebody else, and
// matching on it would hand that person admin. Without the id, the handle
// is all there is to go on. Two missing ids are never a match.
export function isOwner(env, from) {
  if (!from || !from.id) return false;
  const owner = ownerIdentity(env);
  const who = identity(from);
  return Boolean(owner && (owner.userId
    ? owner.userId === who.userId
    : owner.slug === who.slug));
}

// What the person is in the group: 'admin', 'member', 'none' (left, kicked,
// or never joined) or 'unknown' when Telegram could not be asked. Only real
// answers are cached; an unknown is retried on the next tap rather than
// remembered, so a Telegram hiccup never sticks. `maxAgeMs` asks again when
// the remembered answer is older than that, as a write does (ROLE_FRESH_MS).
export async function chatRole(env, chatId, from, { maxAgeMs = ADMIN_CACHE_TTL_MS } = {}) {
  if (!from || !from.id) return 'none';
  if (isOwner(env, from)) return 'admin';
  const key = `${chatId}:${from.id}`;
  const now = Date.now();
  const cached = adminCache.get(key);
  if (maxAgeMs > 0 && cached && cached.expiresAt > now && now - cached.askedAt <= maxAgeMs) return cached.role;
  if (cached) adminCache.delete(key);
  // telegram() never rejects; a network failure comes back as ok: false.
  const member = await telegram(env, 'getChatMember', { chat_id: chatId, user_id: from.id },
    { timeoutMs: ROLE_TIMEOUT_MS });
  // A 400 (no such member) or a 403 (the bot itself is no longer in the
  // group) is Telegram's own answer; a rate limit, a 5xx or a timeout says
  // nothing about the person, and is retried rather than remembered.
  if (!member?.ok && member?.error_code !== 400 && member?.error_code !== 403) return 'unknown';
  const { status, is_member: isMember } = member.result || {};
  const role = status === 'creator' || status === 'administrator' ? 'admin'
    : status === 'member' || (status === 'restricted' && isMember) ? 'member'
      : 'none';
  adminCache.set(key, { role, askedAt: now, expiresAt: now + ADMIN_CACHE_TTL_MS });
  // The bot serves a bounded set of groups, but pruning keeps a busy public
  // group from turning an optimisation into unbounded isolate memory.
  if (adminCache.size > MAX_ADMIN_CACHE_ENTRIES) {
    for (const [entryKey, entry] of adminCache) {
      if (entry.expiresAt <= now || adminCache.size > MAX_ADMIN_CACHE_ENTRIES) {
        adminCache.delete(entryKey);
      }
    }
  }
  return role;
}

// Never rejects: an unknown role reads as not an admin, which is the safe
// answer for the chat panels.
export async function isChatAdmin(env, chatId, from) {
  return (await chatRole(env, chatId, from)) === 'admin';
}

// Fills in the numeric id of a player who was seeded from config by username,
// and keeps that id pointing at one player. Without the id that player can never
// be sent a reminder.
export async function rememberPlayer(env, from) {
  const who = identity(from);
  if (!who.userId || !who.username) return;
  const statements = [env.DB.prepare(
    'UPDATE booking_players SET user_id = ? WHERE slug = ? AND user_id IS NULL'
  ).bind(who.userId, who.slug),
  // Someone can set or change their username long after they were first seated,
  // and config can name them by bare id, so the same human ends up spelled two
  // ways. The numeric id is what proves the two spellings are one person: their
  // old rows move onto the slug they key as now, because otherwise they are
  // offered Join for a court they are already on, take a second seat on it, and
  // are billed twice for the one game.
  //
  // Both spellings can already sit on one booking, where UNIQUE
  // (booking_id, slug) leaves no room to move the old row in: the delete
  // drops the old one first so the merge is one row, not a constraint
  // failure. Only a row that is *theirs* under the new slug counts — the
  // first statement has just claimed any provisional one — because a handle
  // can change hands, and the previous holder's seat under it must neither
  // cost this person their own seat nor be merged into it. Where somebody
  // else holds the slug, their old-slug row is left exactly as it was:
  // matchesPlayer follows the numeric id, so it still finds them.
  //
  // A +1 on the row about to go moves to the one that stays first: it is the
  // same person, and their friend still played and still owes a share.
  env.DB.prepare(
    `UPDATE booking_players SET heads = (
        SELECT MAX(old.heads) FROM booking_players AS old
         WHERE old.booking_id = booking_players.booking_id AND old.user_id = ? AND old.slug != ?)
      WHERE slug = ? AND user_id = ? AND heads < (
        SELECT MAX(old.heads) FROM booking_players AS old
         WHERE old.booking_id = booking_players.booking_id AND old.user_id = ? AND old.slug != ?)`
  ).bind(who.userId, who.slug, who.slug, who.userId, who.userId, who.slug),
  env.DB.prepare(
    `DELETE FROM booking_players
      WHERE user_id = ? AND slug != ?
        AND booking_id IN (
          SELECT booking_id FROM booking_players WHERE slug = ? AND user_id = ?
        )`
  ).bind(who.userId, who.slug, who.slug, who.userId),
  env.DB.prepare(
    `UPDATE booking_players SET slug = ?, name = ?
      WHERE user_id = ? AND slug != ?
        AND booking_id NOT IN (SELECT booking_id FROM booking_players WHERE slug = ?)`
  ).bind(who.slug, who.name, who.userId, who.slug, who.slug)];
  // These statements depend on their order, but D1 can execute the batch in
  // one trip. The fallback keeps lightweight test doubles and local adapters
  // useful without weakening the production path.
  if (typeof env.DB.batch === 'function') {
    await env.DB.batch(statements);
    return;
  }
  for (const statement of statements) await statement.run();
}

function addPlayerStatement(env, chatId, bookingId, player, addedByUserId) {
  return env.DB.prepare(
    `INSERT OR IGNORE INTO booking_players
      (booking_id, chat_id, user_id, slug, name, added_by_user_id, heads, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    bookingId, chatId, player.userId || null, player.slug, player.name,
    addedByUserId || null, player.heads || 1, Date.now()
  );
}

// Every booking starts with whoever booked it plus the organiser's household.
// The booker is seated first because the slice below drops whoever does not fit,
// and the one person who must never lose their seat is the one who made the
// booking. chatId is the real chat the booking was made in, which is where those
// players are reachable for reminders.
export function initialSeats(env, from, capacity, bookedFor = null, companions = {}) {
  const seats = [];
  const seat = (player) => {
    if (player && !seats.some((seated) =>
      seated.slug === player.slug ||
      (seated.userId && player.userId && Number(seated.userId) === Number(player.userId))
    )) seats.push(player);
  };
  // Booked on behalf, the named booker takes the booker's seat — they may
  // carry no numeric id yet, exactly like a config-seeded player. A typed
  // name is a label only: seating it would put a stranger on the tab.
  const booker = bookedFor
    ? (bookedFor.typed ? null : bookedFor)
    : (from && from.id ? identity(from) : null);
  if (booker) seat(booker);
  if (companions.plusOne && from?.id) {
    const actor = identity(from);
    seat(actor);
    const seated = seats.find(p => p.slug === actor.slug || p.userId === actor.userId);
    seated.heads = 2;
  }
  for (const player of companions.players || []) seat(player);
  if (seats.reduce((sum, player) => sum + (player.heads || 1), 0) > capacity) {
    throw new RosterCapacityError('The requested players and guest exceed the court capacity. Start /book again with fewer players.');
  }
  seat(ownerIdentity(env));
  for (const player of defaultPlayers(env)) seat(player);
  let remaining = capacity;
  const selected = [];
  for (const player of seats) {
    const heads = player.heads || 1;
    if (heads > remaining) continue;
    selected.push(player);
    remaining -= heads;
  }
  return selected;
}

export async function seedRoster(env, chatId, bookingId, from, capacity, bookedFor = null, companions = {}) {
  const inserts = initialSeats(env, from, capacity, bookedFor, companions)
    .map(player => addPlayerStatement(env, chatId, bookingId, player, from && from.id));
  // One round trip for the whole roster. A batch runs its statements in
  // order, so the booker still gets the first row and so the first seat.
  if (inserts.length && typeof env.DB.batch === 'function') {
    await env.DB.batch(inserts);
  } else {
    for (const insert of inserts) await insert.run();
  }
}

export async function rosterFor(env, bookingId) {
  return (await env.DB.prepare(
    'SELECT * FROM booking_players WHERE booking_id = ? ORDER BY id'
  ).bind(bookingId).all()).results;
}

// One query for the whole board. Players are matched through their booking
// rather than their own chat_id, because a shared booking can hold people who
// joined from different groups.
// Every roster in the chat, keyed by booking. The query needs only the chat,
// so a caller can run it alongside the bookings read instead of after it;
// a booking with nobody on it is simply absent, which `get(id) || []` reads.
export async function chatRosters(env, chatId) {
  const rosters = new Map();
  const { results } = await env.DB.prepare(
    `SELECT * FROM booking_players
     WHERE booking_id IN (SELECT id FROM bookings WHERE chat_id = ?)
     ORDER BY booking_id, id`
  ).bind(dataChatId(env, chatId)).all();
  for (const player of results) {
    if (!rosters.has(player.booking_id)) rosters.set(player.booking_id, []);
    rosters.get(player.booking_id).push(player);
  }
  return rosters;
}

export async function rostersFor(env, chatId, bookingIds) {
  const rosters = new Map(bookingIds.map((id) => [id, []]));
  if (!bookingIds.length) return rosters;
  const { results } = await env.DB.prepare(
    `SELECT * FROM booking_players
     WHERE booking_id IN (SELECT id FROM bookings WHERE chat_id = ?)
     ORDER BY booking_id, id`
  ).bind(dataChatId(env, chatId)).all();
  for (const player of results) {
    const roster = rosters.get(player.booking_id);
    if (roster) roster.push(player);
  }
  return rosters;
}

// A booking that is still live: not yet ended, scoped to this chat's data.
// Exported because every panel and admin action starts with this exact read.
// Joining and leaving both close when the court starts, so nobody can play a
// full hour and then drop off the roster to dodge their share.
export async function openBooking(env, chatId, bookingId) {
  return env.DB.prepare(
    'SELECT * FROM bookings WHERE id = ? AND chat_id = ? AND ends_at > ?'
  ).bind(bookingId, dataChatId(env, chatId), Date.now()).first();
}

export async function joinBooking(env, chatId, bookingId, from, known = null) {
  if (typeof env.DB.batch === 'function') {
    return ownSlotBatch(env, chatId, bookingId, from, 'join');
  }
  // Test doubles without batch(): the same checks, read and write side by side.
  const now = Date.now();
  if (known && known.starts_at <= now) return { status: 'started', booking: known };
  const who = identity(from);
  const dataChat = dataChatId(env, chatId);
  // The insert carries every check itself — the court is still to come, and
  // it has room — so it goes out alongside the booking read instead of after
  // it: one round trip for the tap rather than two. The count check living
  // inside the insert is also what stops two people racing for the last slot
  // from both winning. OR IGNORE covers someone already on the roster. Heads
  // rather than rows, because a row an admin seated with a friend on it holds
  // two of the court's slots. Joining yourself only ever takes one. The
  // existing-row read rides along too: it only matters when nothing was
  // inserted, and then the row it finds was there before the insert ran.
  const [booking, joined, existing] = await Promise.all([
    known || openBooking(env, chatId, bookingId),
    env.DB.prepare(
      `INSERT OR IGNORE INTO booking_players
        (booking_id, chat_id, user_id, slug, name, added_by_user_id, heads, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?
       WHERE EXISTS (
         SELECT 1 FROM bookings WHERE id = ? AND chat_id = ? AND starts_at > ?
       ) AND (
         SELECT COALESCE(SUM(heads), 0) FROM booking_players WHERE booking_id = ?
       ) < COALESCE((SELECT NULLIF(capacity, 0) FROM bookings WHERE id = ?), ?)`
    ).bind(
      bookingId, chatId, who.userId, who.slug, who.name, who.userId, 1, now,
      bookingId, dataChat, now, bookingId, bookingId, DEFAULT_CAPACITY
    ).run(),
    env.DB.prepare(
      'SELECT id, slug, user_id FROM booking_players WHERE booking_id = ? AND slug = ?'
    ).bind(bookingId, who.slug).first(),
  ]);
  if (!booking) return { status: 'gone' };
  if (booking.starts_at <= now) return { status: 'started', booking };
  if (joined.meta.changes) return { status: 'joined', booking };
  return {
    status: existing
      ? (matchesPlayer(existing, from) ? 'already' : 'identity-conflict')
      : 'full',
    booking,
  };
}

// One shared button per court, doing opposite things to the two kinds of person
// who can tap it. Which one you are is read at the moment of the tap.
export async function toggleBooking(env, chatId, bookingId, from) {
  const [booking, roster] = await Promise.all([
    openBooking(env, chatId, bookingId), rosterFor(env, bookingId),
  ]);
  if (!booking) return { status: 'gone', left: false };
  const onIt = roster.some((player) => matchesPlayer(player, from));
  return onIt
    ? leaveBooking(env, chatId, bookingId, from, booking)
    : joinBooking(env, chatId, bookingId, from, booking);
}

export async function leaveBooking(env, chatId, bookingId, from, known = null) {
  if (typeof env.DB.batch === 'function') {
    return ownSlotBatch(env, chatId, bookingId, from, 'leave');
  }
  const now = Date.now();
  if (known && known.starts_at <= now) return { status: 'started', booking: known };
  // As joining: the delete checks the court is still to come itself, so it
  // and the booking read go out together.
  const [booking, removed] = await Promise.all([
    known || openBooking(env, chatId, bookingId),
    env.DB.prepare(
      `DELETE FROM booking_players
       WHERE booking_id = ? AND (
         (user_id IS NULL AND slug = ?) OR user_id = ?
       ) AND EXISTS (
         SELECT 1 FROM bookings WHERE id = ? AND chat_id = ? AND starts_at > ?
       )`
    ).bind(
      bookingId, identity(from).slug, from && from.id || 0,
      bookingId, dataChatId(env, chatId), now
    ).run(),
  ]);
  if (!booking) return { status: 'gone' };
  if (booking.starts_at <= now) return { status: 'started', booking };
  return { status: removed.meta.changes ? 'left' : 'absent', booking };
}

// The live court read and guarded mutation share one transaction and one
// round trip. A delete, start, capacity change or another last-seat join
// cannot slip between them. The final read explains a refused join.
async function ownSlotBatch(env, chatId, bookingId, from, action) {
  const now = Date.now();
  const who = identity(from);
  const dataChat = dataChatId(env, chatId);
  const live = `SELECT * FROM bookings WHERE id = ? AND chat_id = ? AND ends_at > ?`;
  const guard = `EXISTS (SELECT 1 FROM bookings b WHERE b.id = ? AND b.chat_id = ?
    AND b.starts_at > ? AND b.ends_at > ?)`;
  const mutation = action === 'join'
    ? env.DB.prepare(`INSERT OR IGNORE INTO booking_players
        (booking_id, chat_id, user_id, slug, name, added_by_user_id, heads, created_at)
        SELECT ?, ?, ?, ?, ?, ?, 1, ?
        WHERE ${guard}
          AND NOT EXISTS (SELECT 1 FROM booking_players WHERE booking_id = ? AND user_id = ?)
          AND (SELECT COALESCE(SUM(heads), 0) FROM booking_players WHERE booking_id = ?)
            < (SELECT COALESCE(capacity, ?) FROM bookings WHERE id = ?)`)
      .bind(bookingId, chatId, who.userId, who.slug, who.name, who.userId, now,
        bookingId, dataChat, now, now, bookingId, who.userId, bookingId, DEFAULT_CAPACITY, bookingId)
    : env.DB.prepare(`DELETE FROM booking_players WHERE booking_id = ?
        AND ((user_id IS NULL AND slug = ?) OR user_id = ?) AND ${guard}`)
      .bind(bookingId, who.slug, who.userId || 0, bookingId, dataChat, now, now);
  const existing = action === 'join' ? env.DB.prepare(
    `SELECT id, slug, user_id FROM booking_players WHERE booking_id = ? AND (slug = ? OR user_id = ?)`
  ).bind(bookingId, who.slug, who.userId) : null;
  const { recovered, read, changed, existing: found, undo, heads, actorRevision } = await captureSlotMove(env, {
    chatId, bookingId, who, now, read: env.DB.prepare(live).bind(bookingId, dataChat, now),
    mutation: { action, statement: mutation }, existing,
  });
  if (recovered) return recovered;
  const booking = read.results[0];
  if (!booking) return { status: 'gone' };
  if (booking.starts_at <= now) return { status: 'started', booking };
  if (changed.meta.changes) return { status: action === 'join' ? 'joined' : 'left', booking, undo, heads, actorRevision };
  if (action === 'leave') return { status: 'absent', booking };
  const rows = found.results;
  return { status: rows.some((row) => matchesPlayer(row, from)) ? 'already'
    : rows.length ? 'identity-conflict' : 'full', booking };
}

// The court is charged to whoever is on it as it ends, so an admin's change
// checks it is still open inside the write itself, as Join and Leave do. A
// check in an earlier read let a change racing the end land after the charge,
// or seat somebody on a booking already swept away.
const STILL_OPEN = 'EXISTS (SELECT 1 FROM bookings ob WHERE ob.id = ? AND ob.chat_id = ? AND ob.ends_at > ?)';
const stillOpen = (env, chatId, bookingId) => [bookingId, dataChatId(env, chatId), Date.now()];

// Admins can take someone off a roster right up to the end of the slot, which is
// also how a no-show is kept off the tab: charging happens once the court
// expires, using whoever is still on the roster then.
export async function removeBookingPlayer(env, chatId, bookingId, playerRowId) {
  const [booking, player] = await Promise.all([
    openBooking(env, chatId, bookingId),
    env.DB.prepare('SELECT * FROM booking_players WHERE id = ? AND booking_id = ?')
      .bind(playerRowId, bookingId).first(),
  ]);
  if (!booking || !player) return null;
  const removed = await env.DB.prepare(
    `DELETE FROM booking_players WHERE id = ? AND booking_id = ? AND ${STILL_OPEN}`
  ).bind(playerRowId, bookingId, ...stillOpen(env, chatId, bookingId)).run();
  return removed.meta.changes ? { player, booking } : null;
}

// Everyone the bot can put a name to: the config household, everyone the
// ledger has ever charged, and whoever is seated on a current booking.
// Expired rosters are deleted with their bookings, so the ledger is the long
// memory here. Somebody the bot has never seen can always tap Join themselves.
export async function knownPlayers(env, chatId) {
  const players = new Map();
  const remember = (slug, name, userId) => {
    if (!slug) return;
    const existing = players.get(slug);
    if (!existing) {
      players.set(slug, { slug, name: name || slug, user_id: userId || null });
    } else if (!existing.user_id && userId) {
      existing.user_id = userId;
    }
  };
  for (const player of [ownerIdentity(env), ...defaultPlayers(env), ...unbilledPlayers(env)]) {
    if (player) remember(player.slug, player.name, player.userId);
  }
  const dataChat = dataChatId(env, chatId);
  // Grouped rather than scanned: the ledger is append-only and grows forever,
  // and this sits on the hot path of every admin panel. The name subquery
  // keeps the latest spelling, the same rule the pinned tab uses.
  // The two reads are independent, so they run together; they are merged in
  // the same order as before, ledger first, so the name and id rules hold.
  const [{ results: charged }, { results: seated }] = await Promise.all([
    env.DB.prepare(
      `SELECT l.slug AS slug, MAX(l.user_id) AS user_id,
              (SELECT name FROM ledger
                WHERE chat_id = l.chat_id AND slug = l.slug
                ORDER BY created_at DESC, id DESC LIMIT 1) AS name
       FROM ledger AS l WHERE l.chat_id = ? GROUP BY l.slug ORDER BY l.slug`
    ).bind(dataChat).all(),
    env.DB.prepare(
      `SELECT slug, name, user_id FROM booking_players
       WHERE booking_id IN (SELECT id FROM bookings WHERE chat_id = ?) ORDER BY id`
    ).bind(dataChat).all(),
  ]);
  for (const row of charged) remember(row.slug, row.name, row.user_id);
  for (const row of seated) remember(row.slug, row.name, row.user_id);
  return [...players.values()];
}

// An admin seating somebody. The count check lives inside the insert exactly
// as joinBooking's does, so this cannot squeeze past capacity — opening a slot
// stays an explicit admin decision. Like the other admin actions it stays open
// until the court ends: seating somebody who actually played is how their
// share reaches the tab.
//
// heads is 2 when they are seated with a friend, which is the only way a roster
// row ever stands for two people: the friend has no Telegram identity to key a
// row on, so the member holds both slots and is billed for both. Two free heads
// are needed for that, and one short is refused rather than rounded down.
export async function adminAddPlayer(env, chatId, bookingId, player, addedByUserId, heads = 1) {
  const booking = await openBooking(env, chatId, bookingId);
  if (!booking) return { status: 'gone' };
  const capacity = booking.capacity || DEFAULT_CAPACITY;
  const statement = env.DB.prepare(
    `INSERT OR IGNORE INTO booking_players
      (booking_id, chat_id, user_id, slug, name, added_by_user_id, heads, created_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?
     -- The same person under another key (their @handle, or their numeric
     -- account) may already be on the court, and a second seat would split
     -- the court over a head that never played.
     WHERE NOT EXISTS (
       SELECT 1 FROM booking_players WHERE booking_id = ? AND user_id = ?
     )
     AND ${STILL_OPEN}
     AND (
       SELECT COALESCE(SUM(heads), 0) FROM booking_players WHERE booking_id = ?
     ) <= ?`
  ).bind(
    bookingId, chatId, player.user_id || null, player.slug, player.name,
    addedByUserId || null, heads, Date.now(),
    bookingId, player.user_id || null, ...stillOpen(env, chatId, bookingId), bookingId, capacity - heads
  );
  const { changed: added, actorRevision } = await captureActorMutation(env, statement, bookingId, player.user_id, player.slug);
  if (added.meta.changes) return { status: 'added', booking, actorRevision };
  if (!(await openBooking(env, chatId, bookingId))) return { status: 'gone' };
  const existing = await env.DB.prepare(
    'SELECT id FROM booking_players WHERE booking_id = ? AND (slug = ? OR user_id = ?)'
  ).bind(bookingId, player.slug, player.user_id || null).first();
  return { status: existing ? 'already' : 'full', booking };
}

// Flips an existing member between one head and two. Granting the +1 checks
// capacity inside the update, the same race-proof shape as the inserts;
// taking it back needs no room, since it only frees a slot, but like every
// change here it is refused once the court has ended. Charging reads
// heads when the court expires, so flipping any time before then is enough.
//
// `want` is the state the tapper saw it end up in: true for on, false for off.
// Given, a tap that finds it already there changes nothing ('same'), so a
// retry, or two admins on one court, cannot flip it back. Left out, the tap
// toggles, as the chat panels do: they are redrawn after every tap.
export async function togglePlusOne(env, chatId, bookingId, playerRowId, want) {
  const [booking, player] = await Promise.all([
    openBooking(env, chatId, bookingId),
    env.DB.prepare('SELECT * FROM booking_players WHERE id = ? AND booking_id = ?')
      .bind(playerRowId, bookingId).first(),
  ]);
  if (!booking || !player) return { status: 'gone' };
  const on = (player.heads || 1) > 1;
  if (want !== undefined && Boolean(want) === on) return { status: 'same', booking, player };
  if (on) {
    const { changed: dropped, actorRevision } = await captureActorMutation(env, env.DB.prepare(
      `UPDATE booking_players SET heads = 1 WHERE id = ? AND heads > 1 AND ${STILL_OPEN}`
    ).bind(playerRowId, ...stillOpen(env, chatId, bookingId)), bookingId, player.user_id, player.slug);
    if (dropped.meta.changes) return { status: 'minus', booking, player, actorRevision };
    return (await openBooking(env, chatId, bookingId))
      ? { status: 'same', booking, player } : { status: 'gone' };
  }
  const capacity = booking.capacity || DEFAULT_CAPACITY;
  const { changed: bumped, actorRevision } = await captureActorMutation(env, env.DB.prepare(
    `UPDATE booking_players SET heads = 2
     WHERE id = ? AND heads = 1 AND ${STILL_OPEN}
       AND (SELECT COALESCE(SUM(heads), 0) FROM booking_players WHERE booking_id = ?) < ?`
  ).bind(playerRowId, ...stillOpen(env, chatId, bookingId), bookingId, capacity),
  bookingId, player.user_id, player.slug);
  if (bumped.meta.changes) return { status: 'plus', booking, player, actorRevision };
  if (!(await openBooking(env, chatId, bookingId))) return { status: 'gone' };
  // Missed: either the court is full, or a tap a moment ago already turned it
  // on, which for a tap that wanted it on is no change rather than "full".
  const now = await env.DB.prepare('SELECT heads FROM booking_players WHERE id = ?')
    .bind(playerRowId).first();
  return now && now.heads > 1 ? { status: 'same', booking, player } : { status: 'full', booking };
}

// The organiser's row on a roster, by id where config pins one, else by slug.
export function ownerRow(env, roster) {
  const owner = ownerIdentity(env);
  if (!owner) return null;
  return roster.find((player) => (owner.userId && player.user_id
    ? Number(owner.userId) === Number(player.user_id)
    : player.slug === owner.slug)) || null;
}

// The organiser bringing a guest nobody is charged for. The organiser's own
// shares never reach the tab, so a +1 on their row is a seat that costs the
// guest nothing: the organiser absorbs it, exactly as they absorb the
// household's. Flips the +1 when they are seated; seats them with it when an
// admin took them off.
export async function toggleOwnerGuest(env, chatId, bookingId, addedByUserId, want) {
  const owner = ownerIdentity(env);
  if (!owner) return { status: 'gone' };
  const [booking, roster] = await Promise.all([
    openBooking(env, chatId, bookingId), rosterFor(env, bookingId),
  ]);
  if (!booking) return { status: 'gone' };
  const row = ownerRow(env, roster);
  if (row) return togglePlusOne(env, chatId, bookingId, row.id, want);
  const player = { slug: owner.slug, user_id: owner.userId || null, name: owner.name };
  if (want === false) return { status: 'same', booking, player };
  const added = await adminAddPlayer(env, chatId, bookingId, player, addedByUserId, 2);
  if (added.status === 'added') return { status: 'plus', booking, player, actorRevision: added.actorRevision };
  // Seated by a tap a moment ago: for one that wanted the guest on, no change.
  if (added.status === 'already' && want === true) return { status: 'same', booking, player };
  return added;
}

// `expected` is the capacity the tapper saw. Given, the raise only lands on
// that count, so a retry or a second admin cannot open two slots for one tap.
export async function raiseCapacity(env, chatId, bookingId, expected) {
  const guard = Number.isInteger(expected) ? ' AND capacity = ?' : '';
  const raised = await env.DB.prepare(
    `UPDATE bookings SET capacity = capacity + 1
     WHERE id = ? AND chat_id = ? AND ends_at > ? AND capacity < ?${guard}
     RETURNING capacity`
  ).bind(bookingId, dataChatId(env, chatId), Date.now(), MAX_CAPACITY,
    ...(guard ? [expected] : [])).first();
  return raised ? raised.capacity : null;
}

export async function clearRoster(env, bookingId) {
  await env.DB.prepare('DELETE FROM booking_players WHERE booking_id = ?').bind(bookingId).run();
}
