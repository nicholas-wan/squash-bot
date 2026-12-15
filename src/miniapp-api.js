import {
  addSlot, afterAnswer, flipOwnerGuest, flipPlusOne, kickPlayer, moveOwnSlot, seatPlayer, settleSlotMove,
  undoSlotMove,
} from './actions.js';
import {
  addBooking, authorizeBookingChange, BookingConflictError, BOOKING_CHANGED, BOOKING_STARTED,
  cancelBooking, bookingScreenshot, screenshotEntries,
  courtDetail, courtList, getTimezone, updateBooking,
} from './bookings.js';
import { courtName, compactTimeRange, shortDate } from './format.js';
import { verifyInitData } from './miniapp-auth.js';
import { BookingParseError, bookingFromDraft, extractCourt, parseField } from './parser.js';
import { rememberLedgerIdentity } from './ledger-identity.js';
import {
  chatRole, knownPlayers, ownerName, rememberPlayer, ROLE_FRESH_MS, RosterCapacityError,
} from './players.js';
import { formatMoney } from './pricing.js';
import {
  accountRows, adminTabEntries, followUp, ledgerRowsFor, paymentReceiptHtml, recordPayment,
  sendPrivateNote, tabStory, undoEntry,
} from './tab.js';
import { allowedChats } from './scope.js';

// The Mini App's API. The page is only a drawing of these answers: who is
// asking comes from Telegram's signature, which group from the launch link's
// startapp value, and every call asks Telegram what that person is there:
// somebody not in the group is turned away, and a lookup Telegram could not
// answer comes back as a 503 the page retries. Members get the court list
// and their own Join and Leave, as
// the private 🙋 Join list gives them; everything else — reads included, since
// the rosters are what the shared board deliberately leaves out — is for
// admins. Refusals the chat panels show as alerts come back
// as { ok: false, message } with a 200, so the page has one way to show them;
// HTTP errors are kept for requests that should never have been made.

export const MANAGE_ADMIN = 'Only group admins can manage bookings.';

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

// Only allow known destinations from miniAppLink in a configured group.
function chatFromStartParam(env, startParam) {
  const match = String(startParam).match(/^g(-?\d+)(?:_b\d+|_tab|_screenshots(?:_\d+)?)?$/);
  if (!match) return null;
  const chatId = Number(match[1]);
  return allowedChats(env).includes(chatId) ? chatId : null;
}

const parseDate = (value) => {
  const match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return match ? { y: Number(match[1]), mo: Number(match[2]), d: Number(match[3]) } : null;
};
const parseClock = (value) => {
  const match = String(value || '').match(/^(\d{2}):(\d{2})$/);
  return match ? { h: Number(match[1]), mi: Number(match[2]) } : null;
};

// The form's fields go through the same rules as a typed booking: opening
// hours, a finish after the start, and the reminder times all come from
// bookingFromDraft. The court is read the way the parser reads "court 4",
// and a named court the way the chat wizard reads a typed one: a court saved
// there as "GLASS" used to fail every Mini App save, even one that only
// moved its date. Two courts in one box are still refused, not guessed.
function bookingFromForm(body, now, tz) {
  const raw = String(body.court || '').trim();
  const listed = extractCourt(`court ${raw.replace(/^court\s*/i, '')}`);
  const court = listed.value
    || (listed.choices.length ? null : parseField('court', raw, now, tz).value);
  if (!court) throw new BookingParseError('Type a court number or name, such as 4 or A.');
  const draft = {
    date: parseDate(body.date), start: parseClock(body.start), end: parseClock(body.end), court,
  };
  if (!draft.date) throw new BookingParseError('Choose a date.');
  if (!draft.start) throw new BookingParseError('Choose a start time.');
  return bookingFromDraft(draft, now, tz);
}

async function conflictReply(env, chatId, error) {
  const tz = await getTimezone(env, chatId);
  return json({
    ok: false,
    conflict: true,
    message: 'This overlaps another booking. Save anyway?',
    conflicts: error.conflicts.map((booking) => `${courtName(booking)} · `
      + `${shortDate(booking.starts_at, tz)} · `
      + `${compactTimeRange(booking.starts_at, booking.ends_at, tz)}`),
  }, 409);
}

// Every request the page sends is a handful of short fields. Anything larger is
// refused before it is parsed, and anything but a JSON object reads as empty:
// `null` used to reach the handlers and fail on `body.token` with a 500.
const MAX_BODY_BYTES = 16 * 1024;
const TOO_LARGE = Symbol('too large');
const TOO_LARGE_MESSAGE = 'That request is too large.';

async function readBody(request) {
  try {
    // Counted in bytes, not characters, as it arrives: a streamed body has no
    // length to refuse up front, and reading it to the end first let anyone
    // with launch data make the Worker hold as much as they cared to send.
    const reader = request.body?.getReader();
    if (!reader) return {};
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        reader.cancel().catch(() => {});
        return TOO_LARGE;
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, at);
      at += chunk.byteLength;
    }
    const body = JSON.parse(new TextDecoder().decode(bytes));
    return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  } catch {
    return {};
  }
}

// After a change the court is drawn again from the database, so the page
// never has to guess what its own tap did.
// A tap that found the court already as the screen showed it is no failure:
// the court is redrawn and the message says where it stands.
async function actionReply(env, chatId, bookingId, result, user) {
  return json({
    ok: result.changed || Boolean(result.same), message: result.message,
    court: await courtDetail(env, chatId, bookingId, user),
  });
}

// After a booking is added or changed an admin lands on its court screen; a
// member, who has no court screen, lands back on the list.
async function savedReply(env, chatId, bookingId, user, admin, message) {
  return json(admin
    ? { ok: true, message, court: await courtDetail(env, chatId, bookingId, user) }
    : { ok: true, message, ...(await courtList(env, chatId, { viewer: user, admin })) });
}

// A member's own slot. The reply is the whole list again, since that is the
// screen it was tapped on. The actor also gets the private receipt with Undo;
// a short on-screen toast alone is too easy to miss when closing the app.
// The notices and the board follow the reply when the runtime lets them.
async function slotReply(env, chatId, bookingId, user, admin, action, defer, token) {
  const result = action === 'undo'
    ? await undoSlotMove(env, chatId, token, user, bookingId)
    : await moveOwnSlot(env, chatId, bookingId, user, action);
  if (result.changed) await settleSlotMove(env, chatId, result, user, { defer });
  let listing;
  try {
    listing = await courtList(env, chatId, { viewer: user, admin });
  } catch (error) {
    // The move and its Undo receipt are already committed. A failed drawing
    // must not turn a saved Join/Leave into a misleading "try again" error.
    console.log(`Court list after slot move failed: ${error.stack || error}`);
    listing = { refreshRequired: true };
  }
  return json({
    ok: result.changed, message: result.message, status: result.status, undo: result.undo || null,
    ...listing,
  });
}

const wanted = (body) => (typeof body.on === 'boolean' ? body.on : undefined);

// A route marked member is open to anyone in the group, as the private 🙋 Join
// list is; every other one is refused to a member before its handler runs.
const routes = [
  ['GET', /^screenshots$/, async ({ env, chatId, user, admin }) => json({
    ok: true, entries: await screenshotEntries(env, chatId, user, Date.now(), admin),
  }), { member: true }],
  ['GET', /^screenshots\/(\d+)$/, async ({ env, chatId, match, user, admin }) => {
    const image = await bookingScreenshot(env, chatId, Number(match[1]), user, { verifiedAdmin: admin });
    const remaining = image && image.ends_at - Date.now();
    if (!image || remaining <= 0) return json({ ok: false, message: 'Screenshot unavailable.' }, 404);
    return new Response(new Uint8Array(image.jpeg), { headers: {
      'Content-Type': 'image/jpeg', 'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff', 'X-Remaining-Ms': String(remaining),
    } });
  }, { member: true }],
  ['GET', /^courts$/, async ({ env, chatId, user, admin }) => json({
    ok: true, ...(await courtList(env, chatId, { viewer: user, admin })),
  }), { member: true }],
  ['POST', /^court\/(\d+)\/(join|leave|undo)$/, async ({ env, chatId, match, body, user, admin, defer }) =>
    slotReply(env, chatId, Number(match[1]), user, admin, match[2], defer, body.token), { member: true }],
  ['GET', /^court\/(\d+)$/, async ({ env, chatId, match, user }) => {
    const court = await courtDetail(env, chatId, Number(match[1]), user);
    return court
      ? json({ ok: true, court })
      : json({ ok: false, message: 'That booking has already gone.' });
  }],
  ['POST', /^court\/(\d+)\/seat$/, async ({ env, chatId, match, body, user, defer }) => {
    const heads = Number(body.heads) === 2 ? 2 : 1;
    const result = await seatPlayer(
      env, chatId, Number(match[1]), String(body.slug || ''), heads, user.id, { defer }
    );
    return actionReply(env, chatId, Number(match[1]), result, user);
  }],
  // +1, guest and "room for N" carry the state the screen showed, so a retry
  // or a second admin's stale screen lands as no change rather than undoing
  // the first tap. A page from before this sent none, and still toggles.
  ['POST', /^court\/(\d+)\/plus$/, async ({ env, chatId, match, body, user, defer }) => actionReply(
    env, chatId, Number(match[1]),
    await flipPlusOne(env, chatId, Number(match[1]), Number(body.player),
      { want: wanted(body), defer }), user
  )],
  ['POST', /^court\/(\d+)\/guest$/, async ({ env, chatId, match, body, user, defer }) => actionReply(
    env, chatId, Number(match[1]),
    await flipOwnerGuest(env, chatId, Number(match[1]), user.id, { want: wanted(body), defer }), user
  )],
  ['POST', /^court\/(\d+)\/kick$/, async ({ env, chatId, match, body, user, defer }) => actionReply(
    env, chatId, Number(match[1]),
    await kickPlayer(env, chatId, Number(match[1]), Number(body.player), { defer }), user
  )],
  ['POST', /^court\/(\d+)\/capacity$/, async ({ env, chatId, match, body, user, defer }) => actionReply(
    env, chatId, Number(match[1]),
    await addSlot(env, chatId, Number(match[1]), {
      expected: Number.isInteger(body.expected) ? body.expected : undefined, defer,
    }), user
  )],
  // Changing, cancelling and adding are open to members on the same terms as
  // the chat: anyone may book, and whoever booked a court — or an admin — may
  // change or cancel it until it starts. authorizeBookingChange is that rule,
  // and cancelBooking applies it itself.
  ['POST', /^court\/(\d+)\/edit$/, async ({ env, chatId, match, body, user, admin, now, defer }) => {
    const bookingId = Number(match[1]);
    const permitted = await authorizeBookingChange(env, chatId, bookingId, user, 'edit');
    if (!permitted.allowed) return json({ ok: false, message: permitted.message });
    const parsed = bookingFromForm(body, now, await getTimezone(env, chatId));
    let saved;
    try {
      saved = await updateBooking(
        env, chatId, bookingId, parsed, user, 'Edited in the Mini App',
        { allowConflict: Boolean(body.force), expected: body.expected || null, defer }
      );
    } catch (error) {
      if (error instanceof BookingConflictError) return conflictReply(env, chatId, error);
      throw error;
    }
    const refusals = {
      started: BOOKING_STARTED,
      played: 'That court has already finished, so it can no longer be edited.',
      changed: BOOKING_CHANGED,
      false: 'That booking no longer exists.',
    };
    if (saved !== true) return json({ ok: false, message: refusals[String(saved)] });
    return savedReply(env, chatId, bookingId, user, admin, '✅ Booking updated');
  }, { member: true }],
  ['POST', /^court\/(\d+)\/delete$/, async ({ env, chatId, match, user, admin, defer }) => {
    const result = await cancelBooking(
      env, chatId, Number(match[1]), user, 'Deleted in the Mini App', { defer }
    );
    if (result.status !== 'cancelled') return json({ ok: false, message: result.message });
    return json({
      ok: true, message: 'Booking cancelled',
      ...(await courtList(env, chatId, { viewer: user, admin })),
    });
  }, { member: true }],
  ['POST', /^courts$/, async ({ env, chatId, body, user, admin, now, defer }) => {
    const parsed = bookingFromForm(body, now, await getTimezone(env, chatId));
    // Naming somebody else as the booker, and marking a court free, change who
    // is billed: admin-only, as in the chat wizard. A member's form never
    // shows them, and a hand-made request carrying them is not believed.
    // The booker is resolved fresh, as the wizard's picker does, so the page
    // cannot record somebody under a name or id the bot does not hold.
    let bookedFor = null;
    if (admin && body.booker) {
      const player = (await knownPlayers(env, chatId))
        .find((candidate) => candidate.slug === body.booker);
      if (!player) return json({ ok: false, message: 'That player is no longer known.' });
      bookedFor = { userId: player.user_id || null, slug: player.slug, name: player.name };
    }
    let bookingId;
    try {
      bookingId = await addBooking(env, chatId, parsed, user, 'Added in the Mini App', {
        allowConflict: Boolean(body.force), bookedFor, free: admin && Boolean(body.free),
        receipt: false, defer,
      });
    } catch (error) {
      if (error instanceof BookingConflictError) return conflictReply(env, chatId, error);
      if (error instanceof RosterCapacityError) return json({ ok: false, message: error.message });
      throw error;
    }
    return savedReply(env, chatId, bookingId, user, admin, '✅ Booking added');
  }, { member: true }],

  // The tab. Everyone reads their own; an admin also reads everybody's,
  // records payments of any size, and takes back a /debt entry or a payment
  // recorded by mistake. Slugs travel URL-encoded: a handle starts with @.
  ['GET', /^tab$/, async ({ env, chatId, user, admin: role }) => {
    const [tz, mine, admin, people] = await Promise.all([
      getTimezone(env, chatId), ledgerRowsFor(env, chatId, user), role,
      Promise.resolve(role).then((yes) => (yes ? adminTabEntries(env, chatId) : [])),
    ]);
    return json({
      ok: true, admin, owner: ownerName(env),
      me: tabStory(mine, tz),
      people: people.map((entry) => ({ slug: entry.slug, name: entry.name, balance: entry.balance })),
    });
  }, { member: true }],
  ['GET', /^tab\/person\/([^/]+)$/, async ({ env, chatId, match }) =>
    personReply(env, chatId, decodeURIComponent(match[1]))],
  ['POST', /^tab\/person\/([^/]+)\/pay$/, async ({ env, chatId, match, body, user, defer }) => {
    const slug = decodeURIComponent(match[1]);
    const cents = Math.round(Number(body.cents));
    const result = await recordPayment(env, chatId, slug, cents, user, Number(body.expected), { defer });
    if (result.status === 'amount') {
      return json({ ok: false, message: 'Enter an amount between $0.01 and $1,000.' });
    }
    if (result.status === 'stale') {
      return personReply(env, chatId, slug, {
        ok: false,
        message: `Their balance changed to ${formatMoney(result.balance)} while this was open. `
          + 'Check the amount and record it again.',
      });
    }
    if (result.status !== 'paid') return json({ ok: false, message: 'Nothing on that tab any more.' });
    await followUp(async () => {
      if (result.userId) await sendPrivateNote(env, chatId, result.userId,
        paymentReceiptHtml(result.paid, result.balance));
    }, defer);
    return personReply(env, chatId, slug, {
      ok: true,
      message: `${formatMoney(result.paid)} from ${result.name} recorded.`,
    });
  }],
  ['POST', /^tab\/entry\/(\d+)\/undo$/, async ({ env, chatId, match, defer }) => {
    const undone = await undoEntry(env, chatId, Number(match[1]), { defer });
    if (!undone) {
      return json({ ok: false, message: 'That entry has already gone, or is too old to undo.' });
    }
    const amount = formatMoney(Math.abs(undone.cents));
    const what = undone.payment ? `The ${amount} payment` : `The ${amount} entry`;
    const standing = undone.balance > 0 ? `You now owe <b>${formatMoney(undone.balance)}</b>.`
      : undone.balance < 0 ? `You are <b>${formatMoney(-undone.balance)}</b> in credit.`
        : 'You are all settled.';
    await followUp(async () => {
      if (undone.userId) await sendPrivateNote(env, chatId, undone.userId,
        `↩️ <b>${what} on your squash tab was undone</b> — it was recorded by mistake.\n\n${standing}`);
    }, defer);
    return personReply(env, chatId, undone.slug, {
      ok: true,
      message: `Undone: ${what.toLowerCase()} on ${undone.name}'s tab.`,
    }, undone.name);
  }],
];

// One person's tab for an admin, with whatever the action before it has to say.
// An undo can take away the only row an account had — a /debt typed against
// the wrong person, who had never played — and that is a success, so given
// the name it is answered as an empty, settled tab rather than as a refusal.
async function personReply(env, chatId, slug, extra = { ok: true }, emptyName = null) {
  const [rows, tz] = await Promise.all([accountRows(env, chatId, slug), getTimezone(env, chatId)]);
  if (!rows.length && emptyName) {
    return json({ ...extra, person: { slug, name: emptyName, balance: 0, earlier: null, lines: [] } });
  }
  if (!rows.length) return json({ ok: false, message: 'Nothing on that tab any more.' });
  return json({
    ...extra,
    person: { slug, name: rows[rows.length - 1].name, ...tabStory(rows, tz) },
  });
}

// Told apart from a refusal, so the page offers a retry instead of locking
// an admin out because one Telegram call timed out.
const ROLE_UNKNOWN = 'Telegram did not answer just now. Please try again.';
const NOT_A_MEMBER = 'Only members of the group can use this.';

export async function handleMiniAppApi(request, env, path, now = Date.now(), ctx = null) {
  // Build the full response before starting optional work. A lazy queue
  // prevents notices from racing ahead of the saved result's own reads.
  const later = ctx && typeof ctx.waitUntil === 'function' ? afterAnswer() : null;
  try {
    return await miniAppReply(request, env, path, now, later?.defer);
  } finally {
    if (later) ctx.waitUntil(later.drain());
  }
}

async function miniAppReply(request, env, path, now, defer) {
  if (Number(request.headers.get('Content-Length')) > MAX_BODY_BYTES) {
    return json({ ok: false, message: TOO_LARGE_MESSAGE }, 413);
  }
  const header = request.headers.get('Authorization') || '';
  const session = header.startsWith('tma ')
    ? await verifyInitData(env, header.slice(4), now) : null;
  if (!session) return json({ ok: false, message: 'Open this from the pinned court board.' }, 401);
  const chatId = chatFromStartParam(env, session.startParam);
  if (!chatId) return json({ ok: false, message: 'This link is not for a SquashBot group.' }, 403);
  const { user } = session;
  for (const [method, pattern, handler, { member = false } = {}] of routes) {
    const match = path.match(pattern);
    if (!match || request.method !== method) continue;
    // Membership is checked, not assumed: the launch link is signed, but
    // anybody who has seen it, somebody since removed from the group say,
    // could open it. The same cached getChatMember that answers "admin"
    // answers this, so it costs nothing extra. A write asks again once the
    // remembered answer is half a minute old — a leave may have reached
    // another isolate — and that lookup runs beside the body read.
    const bodyRead = method === 'POST' ? readBody(request) : null;
    const roleRead = chatRole(env, chatId, user,
      path.startsWith('screenshots') ? { maxAgeMs: 0 }
        : method === 'POST' ? { maxAgeMs: ROLE_FRESH_MS } : {});
    // Start the opening screen's reads beside Telegram. Nothing is returned
    // until membership is confirmed, and the admin-only lookups await it.
    const listRead = method === 'GET' && path === 'courts'
      ? courtList(env, chatId, { viewer: user, admin: roleRead.then((role) => role === 'admin') })
        .then((data) => ({ data }), (error) => ({ error }))
      : null;
    if (listRead && defer) defer(listRead);
    const role = await roleRead;
    if (listRead && !defer && (role === 'unknown' || role === 'none')) await listRead;
    if (role === 'unknown') return json({ ok: false, retry: true, message: ROLE_UNKNOWN }, 503);
    if (role === 'none') return json({ ok: false, admin: false, message: NOT_A_MEMBER }, 403);
    const admin = role === 'admin';
    if (!member && !admin) return json({ ok: false, admin: false, message: MANAGE_ADMIN }, 403);
    try {
      if (listRead) {
        const result = await listRead;
        if (result.error) throw result.error;
        return json({ ok: true, ...result.data });
      }
      let body = {};
      if (method === 'POST') {
        // What a tap in the chat does before anything else: tie this account
        // to the handle it was seeded under, so a write keys them as one person.
        // Separate tables, so the two writes and the body read run together.
        [body] = await Promise.all([
          bodyRead, rememberPlayer(env, user), rememberLedgerIdentity(env, chatId, user),
        ]);
        if (body === TOO_LARGE) return json({ ok: false, message: TOO_LARGE_MESSAGE }, 413);
      }
      return await handler({ env, chatId, match, body, user, admin, now, defer });
    } catch (error) {
      if (error instanceof BookingParseError) return json({ ok: false, message: error.message });
      console.log(`Mini App ${method} ${path} failed: ${error.stack || error}`);
      return json({ ok: false, message: 'Something went wrong. Please try again.' }, 500);
    }
  }
  return json({ ok: false, message: 'Not found.' }, 404);
}
