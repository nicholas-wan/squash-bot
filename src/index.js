import { runScheduledMaintenance } from './maintenance-schedule.js';
import { parseBookingCompanions } from './booking-companions.js';
import { bookingFromReceipt, receiptAttachment } from './activesg-receipt.js';
import {
  addSlot, afterAnswer, flipOwnerGuest, flipPlusOne, kickPlayer, moveOwnSlot, seatPlayer,
  settleSlotMove, undoSlotMove,
} from './actions.js';
import { handleMiniAppApi } from './miniapp-api.js';
import { rememberLedgerIdentity } from './ledger-identity.js';
import {
  addBooking, addPlayerView, authorizeBookingChange, boardButtonName, BookingConflictError, bookingPanelView, cancelBooking,
  deletePanelView, receiptView,
  deliverSightedTabNotice, managerView, plusOneView,
  removePlayerView, restoreBoardButtons, runMaintenance, joinPickerView, refreshChatReminders, updateBoard,
  consumeReminderRecovery,
  notifyRosterOfChange,
  bookingScreenshot, screenshotButton, screenshotListView,
} from './bookings.js';
import {
  defaultCapacity, forgetRole, isChatAdmin, isHouseholdPlayer, isOwner, knownPlayers, ownerName,
  rememberPlayer, RosterCapacityError,
} from './players.js';
import { allowedChats } from './scope.js';
import { recoverSlotReceipt } from './slot-undo.js';
import { refreshReminders } from './bookings.js';
import { consumePrivateNoticeRecovery } from './private-notices.js';
import { BookingParseError } from './parser.js';
import { formatMoney } from './pricing.js';
import {
  adjustBalance, adjustmentNote, confirmSettleMarkup, draftAdjustment, matchAccount,
  followUp, myTabView, parseDebtAdjustment, pruneDebtDrafts, recentAdjustments, settleMarkup, settleUser,
  tabBalances, takeDraft, theirTabView, undoAdjustment, updateTab,
} from './tab.js';
import {
  answerCallback, armWebhookAnswer, botId, botUsername, DELETE_SETTLED, deleteEphemeralMessage,
  deleteMessage, editEphemeralMessage, editReplyMarkup, escapeHtml, OK_MARKUP, removePublicCopy,
  replacePrivateButtons, sendMessage, setBotProfilePhoto, telegram,
} from './telegram.js';
import {
  reviewReceipt, beginBooking, beginEditBooking, bookingIntent, dismissKeptSource, handleBookingCallback,
  handleBookingReply, pruneBookingDrafts,
} from './wizard.js';

function chatAllowed(env, chat) {
  const ids = String(env.ALLOWED_CHATS || '').split(',').map((x) => x.trim()).filter(Boolean);
  const chatId = chat && chat.id;
  if (ids.length > 0 && ids.includes(String(chatId))) return true;
  // Printed by `npx wrangler tail` so a new group's id can be read off the first
  // message someone sends there. No message text is logged.
  console.log(
    `Ignored update from chat ${chatId}${chat && chat.title ? ` "${chat.title}"` : ''}. ` +
    'Add that id to ALLOWED_CHATS to enable SquashBot there.'
  );
  return false;
}

function helpHtml(env, chatId) {
  return '🎾 <b>SquashBot</b>\n\n' +
    'Send a booking in natural language:\n' +
    '<code>13 Aug Court 4 9pm</code>\n' +
    '<code>court four tomorrow at 9pm</code>\n' +
    '<code>Friday 8pm-9:30pm, Court 2</code>\n\n' +
    'Courts run <b>7am to 10pm</b>, so 9pm is the last slot.\n' +
    'No end time means one hour. If anything is missing or ambiguous, ' +
    'SquashBot asks with buttons and saves only after confirmation.\n\n' +
    'For privacy, send ActiveSG screenshots directly to the bot. Group photos can notify everyone before deletion.\n\n' +
    `Every court holds <b>${defaultCapacity(env)} players</b> by default — tap ` +
    `${boardButtonName(env, chatId)} on the pinned board to join or leave. Group admins can open extra ` +
    'slots from <b>Manage bookings</b>.\n' +
    'Courts cost <b>$6/hour</b> from 6pm, on weekends, and on Singapore public ' +
    'holidays, and <b>$3/hour</b> before 6pm on other days. Your share appears on ' +
    'the pinned tab after you have played.\n\n' +
    '/courts — refresh the pinned board\n' +
    '/tab — refresh the pinned money tab\n' +
    '/debt +2 player reason — admins: add to or take off a debt\n' +
    '/debt undo — admins: remove a /debt entry made by mistake\n' +
    '/cancel ID — remove a booking\n' +
    '/screenshots — find and view attached ActiveSG screenshots\n' +
    '/book [details] [@player or +1] — book with a player or guest';
}

async function helpBoardMarkup(env, chatId) {
  const rows = [];
  const setting = await env.DB.prepare(
    'SELECT board_message_id FROM settings WHERE chat_id = ?'
  ).bind(chatId).first();
  const internalChatId = String(chatId).replace(/^-100/, '');
  if (setting && setting.board_message_id && /^\d+$/.test(internalChatId)) {
    rows.push([{
      text: '📌 View pinned court board',
      url: `https://t.me/c/${internalChatId}/${setting.board_message_id}`,
    }]);
  }
  rows.push(...OK_MARKUP.inline_keyboard);
  return { inline_keyboard: rows };
}

// Every tap the pinned board and its private panels can produce, one row per
// route, tried in order — a two-part pattern (a seat pick with its slug, a +1
// flip or kick with its row id) must sit above its one-part opener, or the
// opener swallows it. A route with `admin` is refused with that exact toast
// before its handler runs. Telegram never checks that callback data matches a
// button the bot drew, so a modified client can send any string — which taps
// are gated, and which deliberately are not, reads straight down this table.
// sb:manage and sb:pick only *render*, but what they render includes rosters a
// non-admin member is deliberately not shown, so they carry the gate too;
// sb:edit, sb:delete, sb:cancel, and sb:keep guard themselves through
// authorizeBookingChange, whose booker-or-admin rule this table cannot express.
// sb:back is open to everyone but only ever edits the pinned board itself.
// sb:ok and sb:close are open to everyone because the message they clear is
// normally the tapper's own receipt — dismissMessage checks the pinned board
// and tab ids itself, since a hand-sent sb:ok naming one would otherwise
// delete the group's record from under it.
const MANAGE_ADMIN = 'Only group admins can manage bookings.';
const SEAT_ADMIN = 'Only group admins can add players.';
const PLUS_ADMIN = 'Only group admins can change a +1.';
const KICK_ADMIN = 'Only group admins can remove players.';
const boardRoutes = [
  { pattern: /^sb:add$/, handler: beginBoardBooking },
  { pattern: /^sb:manage$/, admin: MANAGE_ADMIN, handler: openManager },
  { pattern: /^sb:back$/, handler: restoreBoard },
  { pattern: /^sb:pick:(\d+)$/, admin: MANAGE_ADMIN, handler: openBookingPanel },
  { pattern: /^sb:edit:(\d+):([dct])$/, handler: openEditForm },
  { pattern: /^sb:delete:(\d+)(?::(r))?$/, handler: openDeleteConfirmation },
  { pattern: /^sb:cancel:(\d+)$/, handler: cancelFromPanel },
  { pattern: /^sb:keep:(\d+)$/, handler: keepFromReceipt },
  { pattern: /^sb:screenshots$/, handler: openScreenshotList },
  { pattern: /^sb:screenshot:(\d+)$/, handler: showBookingScreenshot },
  { pattern: /^sb:join$/, handler: openJoinPicker },
  { pattern: /^sb:(?:close|ok)(?::(\d+))?$/, handler: dismissTapped },
  { pattern: /^sb:full:(\d+)$/, handler: fullCourtToast },
  { pattern: /^sb:(join|leave|tap):(\d+)$/, handler: moveSlot },
  { pattern: /^sb:undo:([A-Za-z0-9_-]{1,48})$/, handler: undoSlot },
  // The head count comes before the slug and is a bare 1 or 2, which is what
  // keeps this apart from the picker's own :h1 / :h2 rows — a slug can start
  // with anything, so the digit has to be matched first and anchored.
  { pattern: /^sb:addp:(\d+):guest$/, admin: SEAT_ADMIN, handler: flipOwnerGuestTapped },
  { pattern: /^sb:addp:(\d+):([12]):(.+)$/, admin: SEAT_ADMIN, handler: seatPickedPlayer },
  { pattern: /^sb:addp:(\d+)(?::h([12]))?$/, admin: SEAT_ADMIN, handler: openSeatPicker },
  { pattern: /^sb:plus:(\d+):(\d+)$/, admin: PLUS_ADMIN, handler: flipPlusOneTapped },
  { pattern: /^sb:plus:(\d+)$/, admin: PLUS_ADMIN, handler: openPlusOnePicker },
  { pattern: /^sb:kick:(\d+):(\d+)$/, admin: KICK_ADMIN, handler: removePickedPlayer },
  { pattern: /^sb:kick:(\d+)$/, admin: KICK_ADMIN, handler: openRemovePicker },
  { pattern: /^sb:cap:(\d+)$/, admin: 'Only group admins can open extra slots.', handler: raiseSlotCount },
];

// The one dispatch both route tables share. Returns true when a route claimed
// the tap, whether its handler ran or its admin guard refused it.
async function dispatchCallback(env, callback, routes) {
  const data = String(callback.data || '');
  for (const route of routes) {
    const match = data.match(route.pattern);
    if (!match) continue;
    if (route.admin
      && !(await isChatAdmin(env, callback.message.chat.id, callback.from))) {
      await answerCallback(env, callback.id, route.admin, true);
      return true;
    }
    await route.handler(env, callback, match);
    return true;
  }
  return false;
}

function handleBoardCallback(env, callback) {
  if (!String(callback.data || '').startsWith('sb:') || !callback.message) {
    return false;
  }
  return dispatchCallback(env, callback, boardRoutes);
}

async function beginBoardBooking(env, callback) {
  await beginBooking(env, {
    chat: callback.message.chat,
    from: callback.from,
    message_id: callback.message.message_id,
  }, '', { forceIntent: true, callbackQueryId: callback.id });
  await answerCallback(env, callback.id, 'Booking form opened');
}

async function openManager(env, callback) {
  await showPanel(env, callback, await managerView(env, callback.message.chat.id));
  await answerCallback(env, callback.id);
}

async function restoreBoard(env, callback) {
  const chatId = callback.message.chat.id;
  if (await isPinnedBoard(env, chatId, callback.message)) {
    await restoreBoardButtons(env, chatId, callback.message.message_id);
  }
  await answerCallback(env, callback.id);
}

// Restoring the board's buttons writes them onto whichever message the tap
// came from, and Telegram never checks callback data against the keyboard it
// drew: a hand-sent sb:back aimed at the pinned tab swapped 🧾 My tab for the
// board's button, and aimed at the availability message it stuck, since that
// message is only redrawn when its own rendering changes. Only the pinned
// board itself is ever given the board's buttons.
async function isPinnedBoard(env, chatId, message) {
  if (!message || message.ephemeral_message_id || !message.message_id) return false;
  const setting = await env.DB.prepare(
    'SELECT board_message_id FROM settings WHERE chat_id = ?'
  ).bind(chatId).first();
  return Boolean(setting && Number(setting.board_message_id) === Number(message.message_id));
}

async function openBookingPanel(env, callback, match) {
  const chatId = callback.message.chat.id;
  const view = await bookingPanelView(env, chatId, Number(match[1]));
  if (view) await showPanel(env, callback, view);
  await answerCallback(env, callback.id, view ? '' : 'That booking has already gone.', !view);
  if (!view) await updateBoard(env, chatId);
}

async function openEditForm(env, callback, match) {
  const chatId = callback.message.chat.id;
  const messageId = callback.message.message_id;
  const permitted = await authorizeBookingChange(
    env, chatId, Number(match[1]), callback.from, 'edit'
  );
  if (!permitted.allowed) {
    await answerCallback(env, callback.id, permitted.message, true);
    return;
  }
  const field = { d: 'date', c: 'court', t: 'time' }[match[2]];
  const found = await beginEditBooking(env, callback, Number(match[1]), field);
  // The toast answers first — the wizard is already on its way, and the
  // board restore below is bookkeeping the tapper should not wait on.
  await answerCallback(env, callback.id,
    found ? `Change ${field} form opened` : 'That booking has already gone.', !found);
  // Restoring the board's buttons only means anything when the tap came off
  // the pinned board itself. From a private panel the message id is the
  // ephemeral one's 0, and the edit was a doomed request on every tap; from
  // any other message it would put the board's buttons on it.
  if (found && await isPinnedBoard(env, chatId, callback.message)) {
    await restoreBoardButtons(env, chatId, messageId);
  }
}

async function openDeleteConfirmation(env, callback, match) {
  const chatId = callback.message.chat.id;
  const permitted = await authorizeBookingChange(
    env, chatId, Number(match[1]), callback.from, 'delete'
  );
  if (!permitted.allowed) {
    await answerCallback(env, callback.id, permitted.message, true);
    return;
  }
  const view = await deletePanelView(env, chatId, Number(match[1]), Date.now(),
    { fromReceipt: match[2] === 'r' });
  if (view) await showPanel(env, callback, view);
  await answerCallback(env, callback.id, view ? '' : 'That booking has already gone.', !view);
  if (!view) await updateBoard(env, chatId);
}

// Keep booking, on a cancel opened from the booker's receipt: the receipt
// comes back. It names the roster, so it is only redrawn for somebody who
// could have cancelled the court — a court already started included, since
// putting a receipt back changes nothing.
async function keepFromReceipt(env, callback, match) {
  const chatId = callback.message.chat.id;
  const bookingId = Number(match[1]);
  const permitted = await authorizeBookingChange(env, chatId, bookingId, callback.from, 'change');
  if (!permitted.allowed && permitted.status !== 'started') {
    await answerCallback(env, callback.id, permitted.message, true);
    return;
  }
  const view = await receiptView(env, chatId, bookingId);
  if (view) await showPanel(env, callback, view);
  await answerCallback(env, callback.id, view ? '' : 'That booking has already gone.', !view);
}

async function cancelFromPanel(env, callback, match) {
  const later = afterAnswer();
  const result = await cancelBooking(
    env, callback.message.chat.id, Number(match[1]), callback.from,
    'Deleted from pinned booking manager', { defer: later.defer }
  );
  const removed = result.status === 'cancelled';
  try {
    await answerCallback(env, callback.id,
      removed ? 'Booking cancelled' : result.message, !removed);
  } finally {
    // The confirmation would otherwise stay up offering to delete a court
    // that is already gone. The toast has said it worked; this only tidies.
    if (removed && callback.message.ephemeral_message_id) {
      later.defer(() => showPanel(env, callback, {
        html: '🗑 <b>Booking cancelled.</b>', replyMarkup: OK_MARKUP,
      }).catch((error) => {
        console.log(`Cancelled panel redraw failed: ${error.stack || error}`);
      }));
    }
    await later.drain();
  }
}

async function openJoinPicker(env, callback) {
  const chatId = callback.message.chat.id;
  // Started, not awaited: the admin lookup is a Telegram round trip that
  // can overlap the picker's own D1 reads. isChatAdmin never rejects, so
  // handing the promise down is safe; the view awaits it when needed.
  const view = await joinPickerView(
    env, chatId, callback.from, isChatAdmin(env, chatId, callback.from)
  );
  if (!view) {
    await answerCallback(env, callback.id, 'There is nothing to join yet.', true);
    return;
  }
  const delivery = await sendPrivatePanel(env, callback, view);
  // A refused send used to be ignored, which read as a dead button — for a
  // brand-new member most of all, the one person Telegram is likeliest to
  // refuse an ephemeral message for. The tap is the only channel left, so
  // the failure is said there, as an alert rather than a toast.
  if (delivery.status === 'failed') {
    await answerCallback(env, callback.id,
      'I could not open your court list. Please tap 🙋 Join again.', true);
    return;
  }
  // Telegram falls back to an ordinary group message when it cannot deliver
  // an ephemeral one, which would publish "Only you can see this list" — and
  // the rosters on it — to the whole group. Same rule as sendPrivately: the
  // public copy goes, and the tapper is told rather than left guessing.
  if (delivery.status === 'public-fallback') {
    await answerCallback(env, callback.id,
      'Telegram would not deliver your private court list. Please tap 🙋 Join again.', true);
    return;
  }
  // An ephemeral message arrives without a notification, so the chat does
  // not always scroll to it; the toast says where to look.
  await answerCallback(env, callback.id, '🎾 Your court list is below ⬇️');
}

// sb:ok:<id> is the OK on a cancelled booking form, carrying the message the
// booking was typed in; dismissKeptSource only removes one the tapper typed.
async function dismissTapped(env, callback, match) {
  await answerCallback(env, callback.id);
  await Promise.all([
    dismissMessage(env, callback),
    match && match[1]
      ? dismissKeptSource(env, callback.message.chat.id, callback.from.id, Number(match[1]))
      : null,
  ]);
}

async function fullCourtToast(env, callback) {
  await answerCallback(env, callback.id,
    'That court is full. A group admin can open another slot.', true);
}

// The toast and the redrawn panel are the tapper's feedback; they go out
// together, and the board follows.
async function answerAndRedraw(env, callback, result, view, later) {
  try {
    await Promise.all([
      answerCallback(env, callback.id, result.message, result.alert),
      result.changed ? view().then((panel) => panel && showPanel(env, callback, panel)) : null,
    ]);
  } finally {
    await later.drain();
  }
}

async function moveSlot(env, callback, match) {
  const chatId = callback.message.chat.id;
  const result = await moveOwnSlot(env, chatId, Number(match[2]), callback.from, match[1]);
  return confirmSlotMove(env, callback, result);
}

async function undoSlot(env, callback, match) {
  const result = await undoSlotMove(env, callback.message.chat.id, match[1], callback.from);
  return confirmSlotMove(env, callback, result);
}

async function confirmSlotMove(env, callback, result) {
  const chatId = callback.message.chat.id;
  if (!result.changed) {
    await answerCallback(env, callback.id, result.message, true);
    return;
  }
  // The slot changed hands the moment the insert or delete ran, so the
  // toast goes out first: it is the one piece of feedback that expires,
  // and it used to wait behind the notification burst, the board edit,
  // and the picker refresh — long enough for Telegram to discard it,
  // which read as a tap that did nothing. The roster's private notices
  // carry the fuller story; the toast only confirms the slot moved.
  await answerCallback(env, callback.id, result.message);
  // Confirm in the tapped private panel, with Undo, rather than leaving a
  // changed list and relying on a second ephemeral message being noticed.
  const later = afterAnswer();
  try {
    await settleSlotMove(env, chatId, result, callback.from,
      { callbackQueryId: callback.id, defer: later.defer,
        panelId: callback.message.ephemeral_message_id,
        confirmActor: callback.message.ephemeral_message_id
          ? (view) => showPanel(env, callback, view) : null });
  } finally {
    await later.drain();
  }
}

async function seatPickedPlayer(env, callback, match) {
  const chatId = callback.message.chat.id;
  const bookingId = Number(match[1]);
  const later = afterAnswer();
  const result = await seatPlayer(
    env, chatId, bookingId, match[3], Number(match[2]), callback.from.id, { defer: later.defer }
  );
  await answerAndRedraw(env, callback, result, () => bookingPanelView(env, chatId, bookingId), later);
}

// Opening the picker and flipping its friend toggle are the same view drawn
// for one head or two, so they are one route: the toggle only re-renders.
async function openSeatPicker(env, callback, match) {
  const chatId = callback.message.chat.id;
  const heads = Number(match[2] || 1);
  const view = await addPlayerView(env, chatId, Number(match[1]), heads);
  if (view) await showPanel(env, callback, view);
  await answerCallback(env, callback.id,
    view ? '' : (heads > 1
      ? 'A +1 needs two free slots, and this court has not got them.'
      : 'Nobody to seat — the court is full, gone, or everyone known is on it.'),
    !view);
}

async function flipPlusOneTapped(env, callback, match) {
  const chatId = callback.message.chat.id;
  const bookingId = Number(match[1]);
  const later = afterAnswer();
  const result = await flipPlusOne(env, chatId, bookingId, Number(match[2]), { defer: later.defer });
  await answerAndRedraw(env, callback, result, () => plusOneView(env, chatId, bookingId), later);
}

// The organiser's free guest, flipped from the seat picker. The picker is
// redrawn rather than left for the booking panel, since seating the rest
// usually follows.
async function flipOwnerGuestTapped(env, callback, match) {
  const chatId = callback.message.chat.id;
  const bookingId = Number(match[1]);
  const later = afterAnswer();
  const result = await flipOwnerGuest(env, chatId, bookingId, callback.from.id, { defer: later.defer });
  await answerAndRedraw(env, callback, result, () => addPlayerView(env, chatId, bookingId), later);
}

async function openPlusOnePicker(env, callback, match) {
  const view = await plusOneView(env, callback.message.chat.id, Number(match[1]));
  if (view) await showPanel(env, callback, view);
  await answerCallback(env, callback.id,
    view ? '' : 'Nobody is on that booking.', !view);
}

async function removePickedPlayer(env, callback, match) {
  const chatId = callback.message.chat.id;
  const later = afterAnswer();
  const result = await kickPlayer(env, chatId, Number(match[1]), Number(match[2]), { defer: later.defer });
  await answerAndRedraw(env, callback, result, () => bookingPanelView(env, chatId, Number(match[1])), later);
}

async function openRemovePicker(env, callback, match) {
  const shown = await removePlayerView(env, callback.message.chat.id, Number(match[1]));
  if (shown) await showPanel(env, callback, shown);
  await answerCallback(env, callback.id,
    shown ? '' : 'Nobody is on that booking.', !shown);
}

async function raiseSlotCount(env, callback, match) {
  const chatId = callback.message.chat.id;
  const later = afterAnswer();
  const result = await addSlot(env, chatId, Number(match[1]), { defer: later.defer });
  await answerAndRedraw(env, callback, result, () => bookingPanelView(env, chatId, Number(match[1])), later);
}

// A private send can come back as an ordinary group message. Everything
// addressed to one person — a panel, a receipt, a reply to a command — goes
// through this one gate, so a roster, a balance, or a reason somebody was
// charged is never left where everyone can read it: the public copy is
// deleted and the caller is told which happened, and owns the wording.
async function deliverPrivately(env, chatId, userId, html, options = {}) {
  const sent = await sendMessage(env, chatId, html, { ...options, receiverUserId: userId });
  if (!sent.ok || !sent.result) return { status: 'failed', sent };
  if (sent.result.ephemeral_message_id) return { status: 'private', sent };
  if (sent.result.message_id) {
    const removed = await removePublicCopy(env, chatId, sent.result.message_id);
    return { status: 'public-fallback', sent, removed };
  }
  return { status: 'failed', sent };
}

async function sendPrivatePanel(env, callback, view) {
  const delivery = await deliverPrivately(env, callback.message.chat.id, callback.from.id, view.html, {
    callbackQueryId: callback.id,
    replyMarkup: view.replyMarkup,
  });
  await expirePanel(env, callback.message.chat.id, callback.from.id, delivery);
  return delivery;
}

// A panel is a working surface, not a record: a court list, Manage, a
// breakdown of somebody's tab. Each tap on 🙋 Join or 🧾 My tab opened a new
// one and none of them ever went, so a person's chat collected stale lists
// and balances. Each is handed to the message sweep a day after it opens.
// Receipts are not, so whoever was told something can keep it.
const PANEL_LIFETIME_MS = 24 * 60 * 60 * 1000;

async function expirePanel(env, chatId, userId, delivery) {
  if (delivery.status !== 'private') return;
  const now = Date.now();
  try {
    await env.DB.prepare(
      `INSERT INTO sent_messages
        (chat_id, receiver_user_id, message_id, is_ephemeral, delete_after, created_at)
       VALUES (?, ?, ?, 1, ?, ?)`
    ).bind(chatId, userId, delivery.sent.result.ephemeral_message_id,
      now + PANEL_LIFETIME_MS, now).run();
  } catch (error) {
    // The panel is already in front of them; only its tidying is lost.
    console.log(`Panel cleanup record failed: ${error.stack || error}`);
  }
}

// Takes the tapped message off the sweep, once it is gone or has become a
// receipt that whoever was told something can keep.
async function leaveSweep(env, callback) {
  const ephemeralId = callback.message.ephemeral_message_id;
  try {
    await env.DB.prepare(
      `DELETE FROM sent_messages WHERE chat_id = ? AND message_id = ? AND is_ephemeral = ?
         AND (is_ephemeral = 0 OR receiver_user_id = ?)`
    ).bind(callback.message.chat.id, ephemeralId || callback.message.message_id,
      ephemeralId ? 1 : 0, callback.from.id).run();
  } catch (error) {
    console.log(`Panel cleanup removal failed: ${error.stack || error}`);
  }
}

// A command's status or error note: useful for a moment and no record of
// anything, so it clears like a panel instead of staying until somebody taps OK.
async function sendCommandNote(env, msg, html, options = {}) {
  const delivery = await deliverPrivately(env, msg.chat.id, msg.from.id, html, {
    replyToEphemeral: msg.ephemeral_message_id || null,
    replyMarkup: OK_MARKUP,
    ...options,
  });
  await expirePanel(env, msg.chat.id, msg.from.id, delivery);
  return delivery;
}

async function showBookingScreenshot(env, callback, match) {
  const chatId = callback.message.chat.id;
  const screenshot = await bookingScreenshot(env, chatId, Number(match[1]), callback.from, {
    includeImage: !env.MINI_APP_URL,
  });
  if (!screenshot) {
    await answerCallback(env, callback.id, 'This screenshot is unavailable to you.', true);
    return;
  }
  const button = screenshotButton(env, chatId, screenshot.id);
  if (button.url) return upgradeScreenshotButton(env, callback, button);
  if (env.MINI_APP_URL) {
    await answerCallback(env, callback.id, 'The screenshot viewer is unavailable right now.', true);
    return;
  }
  return sendPrivateScreenshot(env, callback, screenshot);
}

// Upgrade the tapped button on old receipts without changing cancel controls.
async function upgradeScreenshotButton(env, callback, button) {
  const chatId = callback.message.chat.id;
  const userId = callback.from.id;
  const { ephemeral_message_id: privateId, reply_markup: markup } = callback.message;
  if (privateId && markup?.inline_keyboard?.some(row => row.some(b => b.callback_data === callback.data))) {
    const rows = markup.inline_keyboard.map(row => row.map(b =>
      b.callback_data === callback.data ? { ...button, text: b.text } : b));
    const edited = await replacePrivateButtons(env, chatId, userId, privateId, { inline_keyboard: rows });
    // A stale client may have missed an earlier edit. If Telegram says
    // "not modified", send a fresh link instead of asking for another tap.
    if (edited.ok) {
      await answerCallback(env, callback.id, 'Button updated. Tap it again to open the screenshot.', true);
      return;
    }
  }
  const delivery = await sendPrivatePanel(env, callback, {
    html: 'Open your court receipt in SquashBot.',
    replyMarkup: { inline_keyboard: [[button], ...OK_MARKUP.inline_keyboard] },
  });
  await answerCallback(env, callback.id, delivery.status === 'private'
    ? 'Tap View screenshot in the new private message.' : 'Open Screenshots on the pinned court schedule.', true);
}

async function sendPrivateScreenshot(env, callback, screenshot) {
  const chatId = callback.message.chat.id;
  const userId = callback.from.id;
  // Callback-only delivery has no public chat or DM destination. Telegram
  // derives the viewer and group from the tap, even for a private picker.
  const form = new FormData();
  form.set('photo', new Blob([new Uint8Array(screenshot.jpeg)], { type: 'image/jpeg' }), 'court.jpg');
  form.set('ephemeral_message_parameters', JSON.stringify({ callback_query_id: callback.id }));
  form.set('protect_content', 'true');
  form.set('reply_markup', JSON.stringify(OK_MARKUP));
  const sent = await telegram(env, 'sendPhoto', form, { timeoutMs: 7000 });
  const id = sent.result?.ephemeral_message_id;
  if (!sent.ok || !id) {
    if (sent.result?.message_id && sent.result.chat?.id === chatId) {
      await removePublicCopy(env, chatId, sent.result.message_id);
    }
    await answerCallback(env, callback.id, 'Could not open the private screenshot. Please try again.', true);
    return;
  }
  try {
    const saved = await env.DB.prepare(
      `INSERT INTO sent_messages
       (chat_id, receiver_user_id, message_id, is_ephemeral, delete_after, created_at, booking_id)
       SELECT ?, ?, ?, 1, ends_at, ?, id FROM bookings
       WHERE id = ? AND screenshot_chat_id = ? AND ends_at > ?`
    ).bind(chatId, userId, id, Date.now(), screenshot.id, chatId, Date.now()).run();
    if (!saved.meta.changes) throw new Error('Booking changed');
  } catch {
    const removed = await deleteEphemeralMessage(env, chatId, userId, id).catch(() => null);
    if (!removed?.ok) {
      await env.DB.prepare(
        `INSERT INTO sent_messages
         (chat_id, receiver_user_id, message_id, is_ephemeral, delete_after, created_at, booking_id)
         VALUES (?, ?, ?, 1, ?, ?, ?)`
      ).bind(chatId, userId, id, Date.now(), Date.now(), screenshot.id).run()
        .catch(() => console.log('Could not queue private photo removal'));
    }
    await answerCallback(env, callback.id, 'Could not schedule screenshot removal. Please try again.', true);
    return;
  }
  await answerCallback(env, callback.id, 'Only you can see this screenshot.');
}

async function openScreenshotList(env, callback) {
  await showPanel(env, callback, await screenshotListView(env, callback.message.chat.id, callback.from));
  await answerCallback(env, callback.id);
}

function editSucceeded(result) {
  return result.ok
    || String(result.description || '').includes('message is not modified');
}

// Panels are private to one person. The first tap comes off the shared pinned
// board and has to open a new ephemeral message; every tap after that arrives
// from inside the panel and edits it in place. Nothing here ever writes to the
// pinned message, which is what used to publish hidden bookings to the group.
async function showPanel(env, callback, view) {
  const chatId = callback.message.chat.id;
  const ephemeralId = callback.message.ephemeral_message_id;
  if (ephemeralId) {
    const edited = await editEphemeralMessage(
      env, chatId, callback.from.id, ephemeralId, view.html, view.replyMarkup
    );
    if (!editSucceeded(edited)) {
      const error = new Error(`Could not update private panel: ${edited.description || 'unknown Telegram error'}`);
      error.ambiguous = Boolean(edited.transportError);
      throw error;
    }
    return edited;
  }
  const delivery = await sendPrivatePanel(env, callback, view);
  if (delivery.status !== 'private') {
    const removal = delivery.status === 'public-fallback' && delivery.removed && !delivery.removed.ok
      ? `; public fallback could not be removed: ${delivery.removed.description || 'unknown error'}`
      : '';
    throw new Error(`Could not deliver private panel (${delivery.status})${removal}`);
  }
  return delivery.sent;
}

async function dismissMessage(env, callback) {
  const ephemeralId = callback.message && callback.message.ephemeral_message_id;
  if (ephemeralId) {
    const removed = await deleteEphemeralMessage(
      env, callback.message.chat.id, callback.from.id, ephemeralId
    );
    if (deleteIsSettled(removed)) await leaveSweep(env, callback);
    return;
  }
  const messageId = callback.message && callback.message.message_id;
  if (!messageId) return;
  const chatId = callback.message.chat.id;
  // The pinned board, the pinned tab, and the availability announcement wear
  // no dismiss button, but Telegram never checks callback data against the
  // keyboard it drew, so anyone can send sb:ok naming one of them and have the
  // group's own record deleted. Their ids are read back and refused; every
  // other non-ephemeral message this button lands on is a receipt the tapper
  // is entitled to clear.
  const [pinned, notice] = await Promise.all([
    env.DB.prepare(
      'SELECT board_message_id, tab_message_id FROM settings WHERE chat_id = ?'
    ).bind(chatId).first(),
    env.DB.prepare(
      'SELECT message_id FROM availability_notices WHERE chat_id = ?'
    ).bind(chatId).first(),
  ]);
  const shared = [
    pinned && pinned.board_message_id, pinned && pinned.tab_message_id,
    notice && notice.message_id,
  ].filter(Boolean).map(Number);
  if (shared.includes(Number(messageId))) return;
  if (deleteIsSettled(await deleteMessage(env, chatId, messageId))) await leaveSweep(env, callback);
}

// A delete that failed for now stays on the sweep, which tries it again.
function deleteIsSettled(result) {
  return result.ok || DELETE_SETTLED.test(String(result.description || ''));
}

// tb:mine carries no guard on purpose: anyone may read their own breakdown.
// Everything under it settles money or reads somebody else's, which is admin
// work — the same table shape as the board's, gated the same way.
const SETTLE_ADMIN = 'Only group admins can settle the tab.';
const DEBT_ADMIN = 'Only group admins can change what someone owes.';
const tabRoutes = [
  { pattern: /^tb:mine$/, handler: openMyTab },
  { pattern: /^tb:mine:(.+)$/, admin: 'Only group admins can read another tab.', handler: openTheirTab },
  { pattern: /^tb:back$/, admin: SETTLE_ADMIN, handler: closeSettlePicker },
  { pattern: /^tb:pay$/, admin: SETTLE_ADMIN, handler: openSettlePicker },
  { pattern: /^tb:paid:(\d+):(.+)$/, admin: SETTLE_ADMIN, handler: settleTapped },
  // A confirm button drawn before it carried the amount. It cannot say what
  // the admin agreed to clear, so it only redraws the confirmation.
  { pattern: /^tb:paid:(.+)$/, admin: SETTLE_ADMIN, handler: confirmSettle },
  { pattern: /^tb:pay:(.+)$/, admin: SETTLE_ADMIN, handler: confirmSettle },
  { pattern: /^tb:undo:(\d+)$/, admin: DEBT_ADMIN, handler: undoTapped },
  { pattern: /^tb:debt:(\d+)$/, admin: DEBT_ADMIN, handler: confirmDebtTapped },
  { pattern: /^tb:nodebt:(\d+)$/, admin: DEBT_ADMIN, handler: cancelDebtTapped },
];

function handleTabCallback(env, callback) {
  if (!String(callback.data || '').startsWith('tb:') || !callback.message) {
    return false;
  }
  return dispatchCallback(env, callback, tabRoutes);
}

// The first tap comes off the pinned tab and opens a new private message; a
// Back tap from inside a panel edits it in place, which showPanel tells apart
// by itself.
async function openMyTab(env, callback) {
  const chatId = callback.message.chat.id;
  // The admin lookup overlaps the ledger reads; myTabView awaits it late.
  const view = await myTabView(
    env, chatId, callback.from, isChatAdmin(env, chatId, callback.from)
  );
  await showPanel(env, callback, view);
  // A first open comes off the pinned tab and lands as a new message below
  // it, which nothing announces — an ephemeral message arrives without a
  // notification, so the chat does not always scroll to it. The toast says
  // where to look, exactly as the join picker's does. A tap from inside a
  // panel edits it in place, where a pointer would only mislead.
  await answerCallback(env, callback.id,
    callback.message.ephemeral_message_id ? '' : '🧾 Your tab is below ⬇️');
}

async function openTheirTab(env, callback, match) {
  const view = await theirTabView(env, callback.message.chat.id, match[1]);
  if (view) await showPanel(env, callback, view);
  await answerCallback(env, callback.id,
    view ? '' : 'Nothing on that tab any more.', !view);
}

// Settling used to swap the pinned tab's own keyboard for the settle list. That
// keyboard is everyone's, so while an admin was in it nobody could open 🧾 My
// tab — and if they walked away it stayed that way. It is a private panel now,
// like Manage bookings. Done closes it; on a pinned tab still showing the old
// list from before this change, Done puts the tab's buttons back.
const SETTLE_HEADER = '💵 <b>Settle the tab</b>\n\nTap whoever has paid you. Only you can see this.';

async function settlePanel(env, chatId, balances = null) {
  return { html: SETTLE_HEADER, replyMarkup: await settleMarkup(env, chatId, balances) };
}

async function closeSettlePicker(env, callback) {
  if (callback.message.ephemeral_message_id) await dismissMessage(env, callback);
  else await updateTab(env, callback.message.chat.id);
  await answerCallback(env, callback.id);
}

async function openSettlePicker(env, callback) {
  const chatId = callback.message.chat.id;
  await showPanel(env, callback, await settlePanel(env, chatId));
  await answerCallback(env, callback.id,
    callback.message.ephemeral_message_id ? '' : '💵 The settle list is below ⬇️');
}

async function settleTapped(env, callback, match) {
  const chatId = callback.message.chat.id;
  const later = afterAnswer();
  const settled = await settleUser(env, chatId, match[2], callback.from, Number(match[1]),
    { defer: later.defer });
  // The balance moved after the confirmation was drawn — most often a court
  // charged in between. Nothing was written; the admin is shown the new amount
  // and confirms that instead.
  if (settled && settled.stale) {
    const confirmation = await confirmSettleMarkup(env, chatId, match[2]);
    if (confirmation) await showSettleStep(env, callback, confirmation.markup);
    await answerCallback(env, callback.id,
      `${settled.name}'s balance is now ${formatMoney(settled.balance)}. `
      + 'Check the amount and confirm again.', true);
    return;
  }
  // The ledger went quiet for the one person it is about: close the loop
  // with a private receipt, if they have an id to send it to. Through the
  // same gate as every panel: a receipt naming a balance must not fall back
  // to the group. The toast confirms only the saved settlement.
  try {
    await answerCallback(env, callback.id,
      settled ? `${settled.name} cleared · ${formatMoney(settled.balance)}`
        : 'That balance is already clear.', !settled);
  } finally {
    await followUp(async () => {
      if (settled && settled.user_id) {
        await deliverPrivately(env, chatId, settled.user_id,
          `✅ <b>Payment received</b> — your ${formatMoney(settled.balance)} `
          + 'squash tab is settled. Thank you!', { replyMarkup: OK_MARKUP });
      }
      // Back to the list, for whoever paid next, drawn from the balances the
      // settlement already read.
      if (callback.message.ephemeral_message_id) {
        await showPanel(env, callback, await settlePanel(env, chatId, settled && settled.remaining));
      }
    }, later.defer);
    await later.drain();
  }
}

// A step inside the settle panel. A tap from a pinned tab left showing the old
// in-place list still edits that keyboard, so it can be finished or backed
// out of; every new one is private.
async function showSettleStep(env, callback, markup) {
  if (callback.message.ephemeral_message_id) {
    await showPanel(env, callback, { html: SETTLE_HEADER, replyMarkup: markup });
  } else {
    await editReplyMarkup(env, callback.message.chat.id, callback.message.message_id, markup);
  }
}

async function confirmSettle(env, callback, match) {
  const chatId = callback.message.chat.id;
  const confirmation = await confirmSettleMarkup(env, chatId, match[1]);
  if (!confirmation) {
    if (callback.message.ephemeral_message_id) {
      await showPanel(env, callback, await settlePanel(env, chatId));
    } else {
      await updateTab(env, chatId);
    }
    await answerCallback(env, callback.id, 'That balance is already clear.', true);
    return;
  }
  await showSettleStep(env, callback, confirmation.markup);
  await answerCallback(env, callback.id);
}

// Undo is immediate rather than confirmed: what it removes is one line an
// admin typed moments ago, and getting it back is retyping that line. The
// player was sent a receipt for the entry, so they hear that it has gone.
async function undoTapped(env, callback, match) {
  // The pinned tab is redrawn once the admin has their answer: the entry is
  // gone, and the tab is only a drawing of it.
  const later = afterAnswer();
  try {
    await undoAndAnswer(env, callback, match, later.defer);
  } finally {
    await later.drain();
  }
}

async function undoAndAnswer(env, callback, match, defer) {
  const chatId = callback.message.chat.id;
  const undone = await undoAdjustment(env, chatId, match[1], { defer });
  if (!undone) {
    await answerCallback(env, callback.id,
      'That entry has already been undone, or is too old to undo.', true);
    return;
  }
  const amount = signedMoney(undone.cents);
  let told = '';
  if (undone.userId) {
    const receipt = await deliverPrivately(env, chatId, undone.userId,
      `↩️ <b>The ${amount} entry on your squash tab was undone</b>\n\n`
      + `${escapeHtml(undone.note)} — it was a mistake and has been removed.\n\n`
      + standingLine('You', undone.balance, true),
      { replyMarkup: OK_MARKUP });
    if (receipt.status !== 'private') {
      told = '\n\nThey could not be told privately, so let them know yourself.';
    }
  }
  await showPanel(env, callback, {
    html: `↩️ <b>Undid ${amount} on ${escapeHtml(undone.name)}'s tab</b> — `
      + `${escapeHtml(undone.note)}.\n\n`
      + standingLine(escapeHtml(undone.name), undone.balance) + told,
    replyMarkup: OK_MARKUP,
  });
  // The /debt undo list it was tapped on is a receipt now.
  await leaveSweep(env, callback);
  await answerCallback(env, callback.id);
}

// Who owes whom, in words, from the side of whoever is owed: the organiser,
// who is "you" when they are the one reading. Each player's balance is what
// they owe the organiser, so a negative one is the organiser owing them.
function owingText(env, reader, name, cents, { will = false } = {}) {
  const you = isOwner(env, reader);
  const owner = you ? 'you' : escapeHtml(ownerName(env));
  if (!cents) return `${name} and ${owner} ${will ? 'will be' : 'are'} all square`;
  const amount = `<b>${formatMoney(Math.abs(cents))}</b>`;
  const ownerVerb = will ? 'will owe' : (you ? 'owe' : 'owes');
  return cents > 0
    ? `${name} ${will ? 'will owe' : 'owes'} ${owner} ${amount}`
    : `${owner} ${ownerVerb} ${name} ${amount}`;
}

function sentence(text) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// "+5" and "-5" look alike; "Wei Shen owes you $5" and "You owe Wei Shen $5"
// do not. The preview says which one the entry is, why, and where it leaves
// the balance, so a sign typed the wrong way round is caught before it is
// written rather than undone after the player has been told about it.
function debtPreviewHtml(env, reader, name, cents, reason, balance) {
  const who = escapeHtml(name);
  return '🧾 <b>Check this before it goes on the tab</b>\n\n'
    + `${sentence(owingText(env, reader, who, cents))}\n`
    + `Reason: ${escapeHtml(reason)}\n\n`
    + `Now: ${owingText(env, reader, who, balance)}.\n`
    + `After: ${owingText(env, reader, who, balance + cents, { will: true })}.\n\n`
    + 'Confirm if that is the right way round.';
}

async function confirmDebtTapped(env, callback, match) {
  // As with undo: the entry is written before the answer, the pinned tab
  // redrawn after it.
  const later = afterAnswer();
  try {
    await confirmDebtAndAnswer(env, callback, match, later.defer);
  } finally {
    await later.drain();
  }
}

async function confirmDebtAndAnswer(env, callback, match, defer) {
  const chatId = callback.message.chat.id;
  const draft = await takeDraft(env, chatId, match[1], callback.from);
  if (!draft) {
    await answerCallback(env, callback.id,
      'That entry was already written or cancelled, or is over a day old. '
      + 'Send /debt again.', true);
    return;
  }
  const entry = await adjustBalance(env, chatId,
    { slug: draft.slug, user_id: draft.user_id, name: draft.name },
    draft.amount_cents, draft.reason, callback.from, { defer });
  const moved = `${formatMoney(Math.abs(entry.cents))} `
    + `${entry.cents > 0 ? 'added to' : 'taken off'}`;
  // The ledger just moved for somebody who was not in the conversation, so
  // they hear it from the bot with the reason attached — the same receipt
  // a settlement sends, and for the same reason. Reachable only once they
  // have posted at least once, which is what gives them a numeric id. The
  // receipt names a balance and a reason, so it goes through the gate
  // that keeps it out of the group, and the admin is told when it did not
  // land: an unprompted ephemeral is the kind Telegram is likeliest to
  // drop, and the entry is only fair once the person knows about it.
  let told = '';
  if (entry.userId) {
    const receipt = await deliverPrivately(env, chatId, entry.userId,
      `🧾 <b>${moved} your squash tab</b>\n\n${escapeHtml(draft.reason)}\n\n`
      + standingLine('You', entry.balance, true),
      { replyMarkup: OK_MARKUP });
    if (receipt.status !== 'private') {
      told = '\n\nThey could not be told privately, so let them know yourself.';
    }
  } else {
    told = '\n\nThey have never posted here, so they were not told.';
  }
  await showPanel(env, callback, {
    html: `✅ <b>${moved} ${escapeHtml(entry.name)}'s tab</b> — `
      + `${escapeHtml(draft.reason)}.\n\n`
      + `${sentence(owingText(env, callback.from, escapeHtml(entry.name), entry.balance))}.`
      + told,
    replyMarkup: entry.id
      ? { inline_keyboard: [[undoButton(entry.id), ...OK_MARKUP.inline_keyboard[0]]] }
      : OK_MARKUP,
  });
  // The preview it was tapped on is a receipt now.
  await leaveSweep(env, callback);
  await answerCallback(env, callback.id);
}

async function cancelDebtTapped(env, callback, match) {
  const draft = await takeDraft(env, callback.message.chat.id, match[1], callback.from);
  await showPanel(env, callback, {
    html: draft
      ? `✖️ <b>Cancelled</b> — nothing was written to ${escapeHtml(draft.name)}'s tab.`
      : '✖️ <b>Nothing to cancel</b> — that entry was already written or has expired.',
    replyMarkup: OK_MARKUP,
  });
  await answerCallback(env, callback.id);
}

function signedMoney(cents) {
  return `${cents < 0 ? '−' : '+'}${formatMoney(Math.abs(cents))}`;
}

function undoButton(id) {
  return { text: '↩️ Undo', callback_data: `tb:undo:${id}` };
}

// Every command answers whoever sent it and nobody else, which is the whole
// point of the bot: the group keeps the pinned board and tab, not the traffic.
function privateReply(env, msg, html, replyMarkup = OK_MARKUP) {
  return deliverPrivately(env, msg.chat.id, msg.from.id, html, {
    replyToEphemeral: msg.ephemeral_message_id || null,
    replyMarkup,
  });
}

// privateReply for an answer that is no record of anything: a refusal, a usage
// line, a list to pick from. Clears like a panel.
function expiringReply(env, msg, html, replyMarkup = OK_MARKUP) {
  return sendCommandNote(env, msg, html, { replyMarkup });
}

// Reads the same to the debtor and about them. A balance is only ever one of
// three things, and saying which is what closes the loop a /debt entry opens:
// the amount moved means little without where it left the person.
function standingLine(subject, balance, secondPerson = false) {
  const [owe, be] = secondPerson ? ['owe', 'are'] : ['owes', 'is'];
  if (balance > 0) return `${subject} now ${owe} <b>${formatMoney(balance)}</b>.`;
  if (balance < 0) return `${subject} ${be} <b>${formatMoney(-balance)}</b> in credit.`;
  return `${subject} ${be} all settled.`;
}

const DEBT_USAGE = 'Use <code>/debt +AMOUNT player reason</code>.\n\n'
  + '<code>/debt +2 jared mcdonalds ice cream</code> — adds $2 to what Jared owes\n'
  + '<code>/debt -1 jared played only 30 mins</code> — takes $1 off\n'
  + '<code>/debt undo</code> — removes an entry made by mistake\n\n'
  + 'The reason is required — it is what they read on their own tab.';
const DEBT_ERRORS = {
  usage: DEBT_USAGE,
  amount: `That is not an amount I can read.\n\n${DEBT_USAGE}`,
  huge: 'That is over $1,000, which is a typo more often than not. '
    + 'Send it as smaller entries if you meant it.',
  long: 'That reason is too long for a tab line — keep it under 120 characters.',
};

// Clearing the message needs the Delete Messages admin right. Failing quietly
// would leave the booking in the group while the bot behaves as though it had
// been cleared, so whoever sent it is told to fix the permission.
// Only a public copy can be cleared or kept: one Telegram delivered
// ephemerally carries message_id 0 and is the sender's alone already.
function isPublicMessage(msg) {
  return Boolean(msg && msg.message_id && !msg.ephemeral_message_id);
}

async function clearSentMessage(env, msg, kind = 'booking message') {
  // A delete that fails for now goes on the sweep, so a command cannot stay in
  // the group because of one bad moment.
  const deleted = await removePublicCopy(env, msg.chat.id, msg.message_id);
  if (deleted.ok) return;
  const description = String(deleted.description || '');
  if (/message.*not found|MESSAGE_NOT_FOUND|MESSAGE_ID_INVALID/i.test(description)) return;
  const code = deleted.error_code;
  if (!Number.isInteger(code) || code === 429 || code >= 500) {
    if (kind === 'booking screenshot') {
      await sendCommandNote(env, msg,
        '⚠️ I could not confirm removal. If the image is still visible in the group, please delete it.',
        { replyToEphemeral: null });
    }
    return;
  }
  await sendCommandNote(env, msg,
    `⚠️ Your ${kind} is still in the group — I need the ` +
    '<b>Delete Messages</b> admin right to clear it.',
    { replyToEphemeral: null });
}

// Every update is a sighting: the person behind it is in the group right now,
// which is the one moment a private note is certain to reach them. Anything
// queued for them goes out once their own tap or message has been dealt with,
// so their answer never waits behind it, and a failure here is logged rather
// than allowed to fail the update it rode in on.
export async function handleUpdate(env, update, { identities = null } = {}) {
  try {
    await dispatchUpdate(env, update, identities);
  } finally {
    await noticeSighting(env, update);
  }
}

// Record the tapper or the sender of a text or receipt command.
function updateSender(env, update) {
  const callback = update && update.callback_query;
  if (callback) return callback.message ? { chat: callback.message.chat, from: callback.from } : null;
  const msg = update && update.message;
  if (!msg || !(msg.text || receiptAttachment(msg, env)) || !msg.chat || msg.pinned_message
    || msg.left_chat_member || msg.new_chat_members) return null;
  return { chat: msg.chat, from: msg.from };
}

// Separate tables, so the two identity writes run together.
function rememberSender(env, chat, from) {
  return Promise.all([rememberPlayer(env, from), rememberLedgerIdentity(env, chat.id, from)]);
}

// Every update paid two database writes one after the other before its
// handler ran: the redelivery record, then the sender's identity. Both are
// safe to repeat, so the webhook starts the identity writes alongside the
// record rather than behind it, saving a round trip on every tap. The promise
// settles to the error rather than rejecting, so a failure surfaces where the
// handler waits for it instead of as an unhandled rejection in between.
export function startIdentityWrites(env, update) {
  const sender = updateSender(env, update);
  if (!sender || !allowedChats(env).includes(Number(sender.chat.id))) return null;
  return rememberSender(env, sender.chat, sender.from).then(() => null, (error) => error);
}

async function settleIdentities(env, chat, from, identities) {
  if (!identities) {
    await rememberSender(env, chat, from);
    return;
  }
  const failure = await identities;
  if (failure) throw failure;
}

async function noticeSighting(env, update) {
  const source = (update.callback_query && update.callback_query.message)
    ? { chat: update.callback_query.message.chat, from: update.callback_query.from }
    : (update.message ? { chat: update.message.chat, from: update.message.from } : null);
  if (!source || !source.chat || !source.from) return;
  // Somebody leaving is the one message that proves they are no longer
  // there, so it is not a moment to hand them their tab.
  if (update.message && update.message.left_chat_member) return;
  // Quietly: chatAllowed has already logged an ignored chat once for this update.
  if (!allowedChats(env).includes(Number(source.chat.id))) return;
  try {
    await deliverSightedTabNotice(env, source.chat.id, source.from);
  } catch (error) {
    console.log(`Sighted tab notice failed: ${error.stack || error}`);
  }
}

async function bookReceipt(env, msg, attachment, captionArgs, identities, directGroupId = null) {
  // Start removal before recognition, even when AI or the identity read fails.
  const removal = !directGroupId && isPublicMessage(msg) && clearSentMessage(env, msg, 'booking screenshot');
  const warn = text => directGroupId
    ? sendMessage(env, msg.chat.id, text, { silent: true })
    : sendCommandNote(env, msg, text);
  try {
    if (!directGroupId) await settleIdentities(env, msg.chat, msg.from, identities);
    // Keep offsets relative to Telegram's original caption, even when the
    // owner omitted /book or the command included the bot's username.
    const args = attachment.command ? captionArgs : (msg.caption || '').trim();
    const { details, companions, guestCount } = parseBookingCompanions(args, msg);
    const invalidArgs = attachment.command && /[^\s,.;!]/.test(details);
    if (invalidArgs || guestCount > 1 || /(^|[\s,])(?:\+\d|@)/.test(details)) {
      throw new BookingParseError('Use player tags and at most one guest, for example /book @alice +1.');
    }
    const { booking, partial, jpeg, details: crop, review } = await bookingFromReceipt(env, attachment);
    if (review || directGroupId) {
      await reviewReceipt(env, msg, booking, companions, review,
        jpeg, partial, directGroupId);
      return;
    }
    await addBooking(env, msg.chat.id, booking, msg.from, 'ActiveSG screenshot', {
      companions,
      screenshot: jpeg,
      screenshotNote: crop.hasName ? '' : '⚠️ Crop missing booker’s name.',
    });
  } catch (error) {
    if (error instanceof BookingConflictError) {
      await warn('That court and time overlap a booking already on the board.');
    } else if (error instanceof RosterCapacityError) {
      await warn('⚠️ No booking added. The players and guest exceed the court capacity. Resend with fewer players.');
    } else if (error instanceof BookingParseError) {
      await warn('⚠️ No booking added. ' + escapeHtml(error.message));
    } else {
      throw error;
    }
  } finally {
    await removal;
  }
}

// A DM is only a transport for booking. It never joins ALLOWED_CHATS and
// can never run board, admin or ledger commands. Check actual membership
// every time (including for the configured owner and the final Add tap).
async function directBooking(env, msg, callback) {
  const from = callback?.from ?? msg.from;
  if (!from?.id || from.is_bot || msg.chat.id !== from.id || msg.sender_chat) return;
  const tell = text => callback
    ? answerCallback(env, callback.id, text, true)
    : sendMessage(env, from.id, text, { silent: true });
  if (callback && !/^bw:\d+:/.test(callback.data || '')) return;
  const groups = allowedChats(env);
  if (groups.length !== 1 || groups[0] >= 0) {
    return tell('Private booking needs one configured group.');
  }
  const group = groups[0];
  try {
    const membership = await telegram(env, 'getChatMember', { chat_id: group, user_id: from.id }, { timeoutMs: 4000 });
    const member = membership.result;
    if (!membership.ok || !(member && (['creator', 'administrator', 'member'].includes(member.status)
        || (member.status === 'restricted' && member.is_member === true)))) {
      return tell('I could not verify your group membership. Nothing was added.');
    }
    if (callback) return await handleBookingCallback(env, callback, group);
    if (msg.reply_to_message && msg.text && await handleBookingReply(env, msg, group)) return;
    const text = (msg.text ?? msg.caption ?? '').trim();
    const upload = receiptAttachment(msg, env, true);
    const command = text.match(/^\/book(?:@(\w+))?(?:[,.!:;]?\s+|$)([\s\S]*)$/i);
    if (command?.[1] && (await botUsername(env)) !== command[1].toLowerCase()) return;
    if (!command && (!upload || text.startsWith('/'))) {
      return tell('Send an ActiveSG screenshot or type <code>/book tomorrow c4 9pm</code>.\n' +
        'Only confirmed bookings go on the group board.');
    }
    await rememberSender(env, { id: group }, from);
    const args = (command?.[2] ?? text).trim();
    if (upload) return await bookReceipt(env, msg, upload, args, null, group);
    return await beginBooking(env, msg, args, { forceIntent: true, directGroupId: group });
  } catch (error) {
    console.log('Private booking request failed');
    return tell('I couldn’t finish that request. Check the board before trying again.');
  }
}

async function dispatchUpdate(env, update, identities = null) {
  const callback = update.callback_query;
  const source = callback?.message ?? update.message;
  if (source?.chat?.type === 'private') return directBooking(env, source, callback);
  if (callback && callback.message) {
    if (!chatAllowed(env, callback.message.chat)) return;
    try {
      await settleIdentities(env, callback.message.chat, callback.from, identities);
      if (await handleBoardCallback(env, callback)) return;
      if (await handleTabCallback(env, callback)) return;
      await handleBookingCallback(env, callback);
    } catch (error) {
      console.log(`Callback failed: ${error.stack || error}`);
      // A tap must never die silently: an unanswered callback leaves the
      // button spinning, which reads as a dead bot — even when the change
      // itself committed before the failure. Answering twice is harmless;
      // Telegram ignores the second answer.
      await answerCallback(env, callback.id,
        (error && error.userMessage) || '⚠️ Something went wrong. Please try again.', true);
    }
    return;
  }

  // A membership change makes whatever this isolate remembered about that
  // person wrong — a leave most of all, since the Mini App would otherwise
  // keep letting them in for the rest of the cache's life. Any status change
  // counts: a demoted admin must not keep admin either. chat_member is the
  // full story (kicks and promotions included, once /setup asks for it);
  // the join and leave service messages cover a webhook that has not.
  // Forgetting is harmless anywhere, so it is done quietly in any chat.
  const change = update.chat_member;
  if (change) {
    const user = change.new_chat_member && change.new_chat_member.user;
    if (change.chat && user) forgetRole(change.chat.id, user.id);
    return;
  }
  const msg = update.message;
  if (msg && msg.chat && (msg.left_chat_member || msg.new_chat_members)) {
    for (const user of [msg.left_chat_member, ...(msg.new_chat_members || [])]) {
      if (user && user.id) forgetRole(msg.chat.id, user.id);
    }
    return;
  }
  // Pinning a freshly posted board or tab makes Telegram add a "SquashBot
  // pinned …" notice, which lands below the announcement and says nothing the
  // pin itself does not. The bot's own notices go; a person's pins are theirs.
  if (msg && msg.pinned_message && msg.from && msg.from.id === botId(env)) {
    if (chatAllowed(env, msg.chat)) await deleteMessage(env, msg.chat.id, msg.message_id);
    return;
  }
  const attachment = !msg?.text && receiptAttachment(msg, env);
  if (!(msg?.text || attachment) || !chatAllowed(env, msg.chat)) return;
  const text = attachment ? (attachment.command || '/book') : msg.text.trim();
  // Set once the original has been cleared, so a failure further down can hand
  // the wording back rather than leaving the sender with nothing to retype from.
  let clearedText = null;
  // Held out here so a failure still waits for the delete it started.
  let clearCommand = Promise.resolve();

  try {
    if (!attachment) {
      await settleIdentities(env, msg.chat, msg.from, identities);
      if (await handleBookingReply(env, msg)) return;
    }
    if (!text.startsWith('/')) {
      // The original message goes as soon as its private form opens: the form
      // quotes it ("From: …"), so a misread booking can still be checked
      // against what was typed, and the group is not left holding it. Until
      // 26 Nov 2026 it stayed until Confirm. A form that fails to open clears
      // it too, in a finally, and hands the wording back below.
      const isBooking = bookingIntent(text, msg);
      // The gate is deliberately loose — "I booked 2 tickets" reads as a
      // booking — and it is the delete that makes that expensive: ordinary
      // chat from a member was being cleared out of the group for looking
      // like a court. The operator books every court and is a group admin,
      // so anyone else's booking-shaped text is left exactly as it is: no
      // form, nothing deleted, nothing said. The admin lookup is a Telegram
      // round trip, which is why it hangs off isBooking rather than running
      // on every message in the chat. /book stays open to everyone.
      if (isBooking && !(await isChatAdmin(env, msg.chat.id, msg.from))) return;
      // A form that declined to open must not take the message with it.
      let opened = null;
      try {
        opened = await beginBooking(env, msg, text);
      } finally {
        if (isPublicMessage(msg) && (opened === true || (isBooking && opened === null))) {
          if (opened === null) clearedText = text;
          await clearSentMessage(env, msg);
        }
      }
      return;
    }

    // People punctuate commands the way they punctuate sentences — "/book,
    // tmr c4 9pm" — and the strict shape used to drop exactly that on the
    // floor without a word, which reads as a broken bot. One trailing
    // punctuation mark after the command (or its @mention) is forgiven, and
    // the args begin wherever they begin.
    const match = text.match(/^\/(\w+)(@\w+)?[,.:;!]?\s*([\s\S]*)$/);
    if (!match) return;
    const command = match[1].toLowerCase();
    const mention = match[2] || null;
    const args = match[3].trim();
    const knownCommands = new Set([
      'start', 'help', 'book', 'courts', 'cancel', 'tab', 'debt', 'screenshots',
    ]);
    // Only process a command when its explicit recipient is verified.
    if (mention) {
      const me = await botUsername(env);
      const target = mention.slice(1).toLowerCase();
      if (!me && attachment) {
        // A configured Mini App link is a hint for warning the sender, never
        // authority to delete an upload that could be for another bot.
        const configured = /^https:\/\/t\.me\/(\w+)(?:\/|$)/i.exec(env.MINI_APP_URL || '');
        if (configured?.[1].toLowerCase() === target) {
          await sendCommandNote(env, msg, '⚠️ No booking added. I couldn’t verify the bot name. ' +
            'Your photo may still be visible. Delete it and resend with /book.');
        }
        return;
      }
      if (!me || target !== me) return;
    }
    // A command the bot does not know used to get silence, which reads exactly
    // like a broken bot.
    if (!knownCommands.has(command)) {
      if (mention) return;
      await sendCommandNote(env, msg,
        `I don't know <code>/${escapeHtml(command)}</code>. ` +
        'Try /book, /courts, /tab, /cancel, or /help.');
      return;
    }
    // /book and /debt are registered as ephemeral, but old clients and
    // photos can still arrive publicly. Delete only actual public messages.
    // clearSentMessage reports Telegram failures itself and resolves, so it is
    // safe to start here and await alongside the command's useful work.
    // /book is cleared once its form has opened or failed to, so a failure
    // can still hand its wording back.
    if (command !== 'book' && isPublicMessage(msg)) {
      if (args) clearedText = text;
      clearCommand = clearSentMessage(env, msg, 'command');
    }

    if (command === 'start' || command === 'help') {
      const [replyMarkup] = await Promise.all([
        helpBoardMarkup(env, msg.chat.id), clearCommand,
      ]);
      await sendCommandNote(env, msg, helpHtml(env, msg.chat.id), { replyMarkup });
      return;
    }
    if (command === 'book') {
      if (attachment) {
        await bookReceipt(env, msg, attachment, args, identities);
        return;
      }
      let opened = null;
      // Like a typed booking, "/book <details>" goes as soon as the form opens,
      // which quotes it.
      try {
        opened = await beginBooking(env, msg, args, { forceIntent: true });
      } finally {
        if (isPublicMessage(msg)) {
          if (opened === null && args) clearedText = text;
          await clearSentMessage(env, msg, 'command');
        }
      }
      return;
    }
    if (command === 'screenshots') {
      const [view] = await Promise.all([screenshotListView(env, msg.chat.id, msg.from), clearCommand]);
      await sendCommandNote(env, msg, view.html, { replyMarkup: view.replyMarkup });
      return;
    }
    // Both refresh commands answer even when nothing changed: a command whose
    // success looks identical to silence cannot be told apart from a broken
    // bot, which is exactly how one outage went unnoticed.
    if (command === 'courts') {
      const [pinned] = await Promise.all([
        updateBoard(env, msg.chat.id), clearCommand,
      ]);
      await sendCommandNote(env, msg,
        pinned ? '🎾 Board refreshed — it is the pinned message.'
          : '🎾 Nothing is booked right now, so there is no board. It returns with the next booking.');
      return;
    }
    if (command === 'tab') {
      const [pinned] = await Promise.all([
        updateTab(env, msg.chat.id), clearCommand,
      ]);
      if (pinned) {
        await sendCommandNote(env, msg, '💰 Tab refreshed — it is the pinned message.');
        return;
      }
      // With everyone settled there is no pinned tab and so no 🧾 button —
      // which left no way at all to read your own history. The command is the
      // only door left, so it opens the same private breakdown the button does.
      // It carries their own charges, so it goes through the gate that keeps
      // a private breakdown out of the group.
      const view = await myTabView(
        env, msg.chat.id, msg.from, isChatAdmin(env, msg.chat.id, msg.from)
      );
      const delivery = await privateReply(env, msg,
        `💰 Nothing outstanding on the group tab.\n\n${view.html}`, view.replyMarkup);
      await expirePanel(env, msg.chat.id, msg.from.id, delivery);
      return;
    }
    // Money the courts did not produce: a ball somebody replaced, cash handed
    // over outside the tab, half an hour of a court somebody missed. It moves
    // money, so it is admin-gated like every other route that does, and it
    // lands as an ordinary ledger row — which is what puts it in that
    // person's own breakdown, reason and all, beside the courts they played.
    if (command === 'debt') {
      const [admin] = await Promise.all([
        isChatAdmin(env, msg.chat.id, msg.from), clearCommand,
      ]);
      if (!admin) {
        await expiringReply(env, msg, 'Only group admins can change what someone owes.');
        return;
      }
      // The Undo button on a confirmation is gone once it is dismissed, so
      // this is the way back to an entry noticed late.
      if (/^undo$/i.test(args.trim())) {
        const recent = await recentAdjustments(env, msg.chat.id);
        await expiringReply(env, msg, recent.length
          ? '↩️ <b>Undo a /debt entry</b>\n\nTap the one made by mistake. It comes off '
            + 'their tab as though it was never written, and they are told.'
          : 'There is no /debt entry from the last 7 days to undo.',
        recent.length ? { inline_keyboard: [
          ...recent.map((row) => [{
            ...undoButton(row.id),
            text: `↩️ ${row.name} ${signedMoney(row.amount_cents)} · ${adjustmentNote(row)}`,
          }]),
          ...OK_MARKUP.inline_keyboard,
        ] } : OK_MARKUP);
        return;
      }
      const parsed = parseDebtAdjustment(args);
      if (parsed.error) {
        await expiringReply(env, msg, DEBT_ERRORS[parsed.error]);
        return;
      }
      const matched = matchAccount(await knownPlayers(env, msg.chat.id), parsed.target);
      if (matched.error) {
        const who = `<b>${escapeHtml(parsed.target)}</b>`;
        await expiringReply(env, msg, matched.error === 'ambiguous'
          ? `More than one player answers to ${who} — name them by @handle.`
          : `I don't know ${who}. Only somebody already on a court or on the tab `
            + 'can be charged, so that a typo never opens an account of its own.');
        return;
      }
      // The organiser pays the courts and the household plays on them for
      // free: none of them has a tab, and a row for one would put the
      // organiser on their own tab as a debtor.
      if (isHouseholdPlayer(env, matched.player)) {
        await expiringReply(env, msg,
          `<b>${escapeHtml(matched.player.name)}</b> plays for free and is never on the tab.`);
        return;
      }
      // Nothing is written yet: the admin reads back what the sign means and
      // confirms it. See draftAdjustment. A preview nobody answers clears with
      // the draft, a day later; Confirm takes it off the sweep as a receipt.
      const draft = await draftAdjustment(
        env, msg.chat.id, matched.player, parsed.cents, parsed.reason, msg.from
      );
      await expiringReply(env, msg,
        debtPreviewHtml(env, msg.from, matched.player.name, parsed.cents, parsed.reason,
          draft.balance),
        { inline_keyboard: [[
          { text: '✅ Confirm', callback_data: `tb:debt:${draft.id}` },
          { text: '✖️ Cancel', callback_data: `tb:nodebt:${draft.id}` },
        ]] });
      return;
    }
    if (command === 'cancel') {
      if (!/^\d+$/.test(args)) {
        await Promise.all([clearCommand, sendCommandNote(env, msg,
          'Use <code>/cancel ID</code>, for example <code>/cancel 3</code>.')]);
        return;
      }
      // The reply goes out before the roster's notices and the board.
      const later = afterAnswer();
      const [result] = await Promise.all([
        cancelBooking(env, msg.chat.id, Number(args), msg.from, `/cancel ${args}`,
          { defer: later.defer }),
        clearCommand,
      ]);
      try {
        const replies = {
          cancelled: `🗑 Removed booking <b>#${escapeHtml(args)}</b>.`,
          gone: `I couldn't find booking <b>#${escapeHtml(args)}</b>.`,
        };
        const html = replies[result.status] || escapeHtml(result.message);
        // A removal is a receipt and stays. A refusal or a wrong id is a note.
        if (result.status === 'cancelled') {
          await deliverPrivately(env, msg.chat.id, msg.from.id, html, {
            silent: true,
            replyToEphemeral: msg.ephemeral_message_id || null,
            replyMarkup: OK_MARKUP,
          });
        } else {
          await sendCommandNote(env, msg, html, { silent: true });
        }
      } finally {
        await later.drain();
      }
      return;
    }
  } catch (error) {
    // The detail belongs in the log, not in the chat: an internal message can
    // carry SQL, ids, or configuration. The wizard sends its own wording for
    // anything the person can actually act on before it throws.
    console.log(`Update failed: ${error.stack || error}`);
    const note = (error && error.userMessage) || '⚠️ Something went wrong. Please try again.';
    await clearCommand;
    if (clearedText) {
      // Their message was deleted before this failed, so it only exists here:
      // it never expires, and a public fallback stays, showing only what they
      // had already posted to the group. A /debt is the exception: it names
      // somebody's money, so it is never put back where the group can read it.
      const handBack = `${note}\n\n<code>${escapeHtml(clearedText)}</code>`;
      const options = {
        replyToEphemeral: msg.ephemeral_message_id || null,
        replyMarkup: OK_MARKUP,
      };
      if (/^\/debt\b/i.test(clearedText)) {
        await deliverPrivately(env, msg.chat.id, msg.from.id, handBack, options);
      } else {
        await sendMessage(env, msg.chat.id, handBack, { ...options, receiverUserId: msg.from.id });
      }
    } else {
      await sendCommandNote(env, msg, note);
    }
  }
}

// How long the webhook response may wait for the first toast. The slowest
// pre-answer path — opening the court list, one ephemeral send to Amsterdam —
// sits well under a second, so anything past this bound is Telegram misbehaving,
// where a plain ok and an HTTPS answer is the safer shape.
const WEBHOOK_ANSWER_WAIT_MS = 2000;

// How stale the maintenance heartbeat may read before the root URL answers
// 500. Five minutes of missed every-minute ticks is an outage, not a blip.
const HEARTBEAT_STALE_S = 5 * 60;

// Update just the booking command in existing menus without touching the
// webhook, profile, messages or other command settings. Verify Telegram's copy.
async function makeBookPrivate(env) {
  const scopes = [{}, { scope: { type: 'all_group_chats' } }, { scope: { type: 'all_chat_administrators' } }];
  const results = await Promise.all(scopes.map(async scope => {
    const current = await telegram(env, 'getMyCommands', scope);
    if (!current.ok || !Array.isArray(current.result)) return false;
    const book = current.result.find(item => item.command === 'book');
    if (!book) return false;
    if (book.is_ephemeral) return true;
    const commands = current.result.map(item => item === book ? { ...item, is_ephemeral: true } : item);
    const saved = await telegram(env, 'setMyCommands', { ...scope, commands });
    if (!saved.ok) return false;
    const check = await telegram(env, 'getMyCommands', scope);
    return check.ok && Array.isArray(check.result) &&
      check.result.some(item => item.command === 'book' && item.is_ephemeral === true);
  }));
  return Response.json({ default: results[0], group: results[1], admin: results[2] },
    { status: results.every(Boolean) ? 200 : 502 });
}

function adminAuthorized(request, env) {
  if (!env.ADMIN_SECRET) return false;
  return request.headers.get('Authorization') === `Bearer ${env.ADMIN_SECRET}`
    || request.headers.get('X-Admin-Secret') === env.ADMIN_SECRET;
}

// How long an update id is remembered. Telegram gives up redelivering long
// before this, and the table is pruned on every arrival so it never grows
// past a day of traffic.
const PROCESSED_UPDATE_TTL_MS = 24 * 60 * 60 * 1000;

// Telegram redelivers an update until the webhook answers 2xx, and nothing
// else here tells a redelivery from a new tap or command. Charges are unique
// per booking and player, and a settlement is conditional on the balance it
// read — but a /debt entry is a plain append, so a redelivered one is a second
// row on somebody's tab. Every update is recorded by id before it is handled;
// a repeat is answered ok and dropped. An update with no id (tests, hand-sent
// requests) is handled as before. The bookkeeping must not cost the update
// itself, so a failure here is logged and the update goes through.
async function firstSighting(env, update) {
  const updateId = update && update.update_id;
  if (!Number.isInteger(updateId)) return true;
  const now = Date.now();
  const record = env.DB.prepare(
    'INSERT OR IGNORE INTO processed_updates (update_id, seen_at) VALUES (?, ?)'
  ).bind(updateId, now);
  const prune = env.DB.prepare('DELETE FROM processed_updates WHERE seen_at < ?')
    .bind(now - PROCESSED_UPDATE_TTL_MS);
  try {
    let inserted;
    if (typeof env.DB.batch === 'function') {
      [inserted] = await env.DB.batch([record, prune]);
    } else {
      inserted = await record.run();
      await prune.run();
    }
    // A double that reports no change count is read as a first sighting: the
    // only safe misreading is the one that handles an update.
    return !(inserted && inserted.meta && inserted.meta.changes === 0);
  } catch (error) {
    console.log(`Update dedup failed: ${error.stack || error}`);
    return true;
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/webhook') {
      if (!env.WEBHOOK_SECRET
        || request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.WEBHOOK_SECRET) {
        return new Response('forbidden', { status: 403 });
      }
      let update;
      try {
        update = await request.json();
      } catch {
        return new Response('bad request', { status: 400 });
      }
      const identities = startIdentityWrites(env, update);
      if (!(await firstSighting(env, update))) {
        // Harmless to have repeated; only kept alive until it finishes.
        if (identities) ctx.waitUntil(identities);
        console.log(`Update ${update.update_id} redelivered by Telegram; already handled`);
        return new Response('ok');
      }
      const callback = update && update.callback_query;
      if (callback && callback.id) {
        const started = Date.now();
        // The first toast rides back on this very response when it is ready in
        // time, sparing the tapper the round trip to Amsterdam that a separate
        // answerCallbackQuery costs. The wait is bounded: past it the arm is
        // dropped, the answer falls back to HTTPS, and Telegram is not left
        // holding the webhook long enough to redeliver the whole update.
        const reply = armWebhookAnswer(callback.id);
        ctx.waitUntil(handleUpdate(env, update, { identities }).finally(() => reply.disarm()));
        const answer = await Promise.race([
          reply.promise,
          new Promise((resolve) => setTimeout(() => resolve(null), WEBHOOK_ANSWER_WAIT_MS)),
        ]);
        if (!answer) reply.disarm();
        // One line per tap for `npx wrangler tail`: the colo names which side
        // of the world this ran on — next to Telegram (EU colos) or next to
        // the D1 primary (SIN) — and the duration is what the tapper waited
        // for their toast. Slowness blames whichever backend is far away.
        console.log(
          `Webhook callback handled at ${(request.cf && request.cf.colo) || 'unknown colo'}: `
          + `${answer ? 'toast rode the response' : 'no toast in time'} `
          + `after ${Date.now() - started}ms`
        );
        return answer
          ? new Response(JSON.stringify(answer), {
            headers: { 'Content-Type': 'application/json' },
          })
          : new Response('ok');
      }
      ctx.waitUntil(handleUpdate(env, update, { identities }));
      return new Response('ok');
    }

    if (url.pathname.startsWith('/api/app/')) {
      return handleMiniAppApi(request, env, url.pathname.slice('/api/app/'.length), Date.now(), ctx);
    }

    if (url.pathname === '/setup') {
      if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
      if (!adminAuthorized(request, env)) return new Response('forbidden', { status: 403 });
      if (!env.BOT_TOKEN || !env.WEBHOOK_SECRET) {
        return new Response('BOT_TOKEN and WEBHOOK_SECRET must be configured first.', { status: 500 });
      }
      if (url.searchParams.get('commands') === 'book') return makeBookPrivate(env);
      const webhook = await telegram(env, 'setWebhook', {
        url: `${url.origin}/webhook`, secret_token: env.WEBHOOK_SECRET,
        // chat_member tells the bot when somebody leaves, is kicked, or
        // changes role, so their cached membership is dropped at once.
        // Telegram only sends it when asked for by name.
        allowed_updates: ['message', 'callback_query', 'chat_member'],
      });
      // Typed /book and /debt should never generate a public notification.
      // Captions on photos can still be public. Send those to the bot in a DM.
      // The menu is scoped: members see the everyday commands, group admins
      // additionally see /cancel — parameterised and rarely theirs to run, so
      // it only earns menu space for the people managing bookings. Typing a
      // command still works for anyone the handler allows; scope only changes
      // the menu.
      const memberCommands = [
        { command: 'book', description: 'Add a court booking', is_ephemeral: true },
        { command: 'screenshots', description: 'Find and view booking screenshots' },
        { command: 'courts', description: 'Show or refresh the pinned court board' },
        { command: 'tab', description: 'Show or refresh the pinned money tab' },
        { command: 'help', description: 'Show examples' },
      ];
      const adminCommands = [
        ...memberCommands,
        { command: 'cancel', description: 'Cancel a booking by ID' },
        { command: 'debt', description: "Add to or take off a player's tab", is_ephemeral: true },
      ];
      const commands = await telegram(env, 'setMyCommands', { commands: adminCommands });
      const groupMenu = await telegram(env, 'setMyCommands', {
        commands: memberCommands, scope: { type: 'all_group_chats' },
      });
      const adminMenu = await telegram(env, 'setMyCommands', {
        commands: adminCommands, scope: { type: 'all_chat_administrators' },
      });
      const profile = await telegram(env, 'setMyName', { name: 'SquashBot' });
      const allowedChatIds = String(env.ALLOWED_CHATS || '').split(',').map((id) => id.trim()).filter(Boolean);
      const chats = await Promise.all(allowedChatIds.map((chatId) => telegram(env, 'getChat', { chat_id: chatId })));
      const ok = webhook.ok && commands.ok && groupMenu.ok && adminMenu.ok
        && profile.ok && chats.every((chat) => chat.ok);
      const chatNames = chats.filter((chat) => chat.ok).map((chat) => chat.result.title || chat.result.id).join(', ');
      return new Response(ok
        ? `SquashBot webhook, commands, and profile are ready. Allowed chats: ${chatNames}.`
        : JSON.stringify({ webhook, commands, groupMenu, adminMenu, profile, chats }), {
        status: ok ? 200 : 500,
      });
    }

    if (url.pathname === '/refresh') {
      if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
      if (!adminAuthorized(request, env)) return new Response('forbidden', { status: 403 });
      const chatIds = String(env.ALLOWED_CHATS || '').split(',').map((id) => id.trim()).filter(Boolean);
      const outcomes = await Promise.all(chatIds.map(async (chatId) => {
        try {
          await updateBoard(env, Number(chatId));
          await updateTab(env, Number(chatId));
          await refreshChatReminders(env, Number(chatId));
          return `${chatId}: ok`;
        } catch (error) {
          console.log(`Refresh for chat ${chatId} failed: ${error.stack || error}`);
          return `${chatId}: failed (${error.message})`;
        }
      }));
      return new Response(`Refreshed board, tab and reminders — ${outcomes.join('; ')}`);
    }

    if (url.pathname === '/profile-photo') {
      if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
      if (!adminAuthorized(request, env)) return new Response('forbidden', { status: 403 });
      const result = await setBotProfilePhoto(env,
        'https://raw.githubusercontent.com/nicholas-wan/squash-bot/main/assets/squashbot-logo.jpg');
      return new Response(result.ok ? 'SquashBot profile photo updated.' : JSON.stringify(result), {
        status: result.ok ? 200 : 502,
      });
    }

    if (url.pathname !== '/') return new Response('not found', { status: 404 });
    if (!['GET', 'HEAD'].includes(request.method)) {
      return new Response('method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
    }
    // The root is a health check, not a greeting: the maintenance heartbeat
    // is the one signal that proves the cron and the database both work, so
    // a dumb uptime pinger watching this URL catches a dead bot in minutes.
    // Fresh is generous — the cron fires every minute.
    try {
      const row = await env.DB.prepare('SELECT beat_at FROM heartbeat WHERE id = 1').first();
      if (!row) {
        return new Response('squashbot is running, but no maintenance tick is recorded yet',
          { status: 500 });
      }
      const staleSeconds = Math.round((Date.now() - row.beat_at) / 1000);
      if (staleSeconds > HEARTBEAT_STALE_S) {
        return new Response(
          `squashbot maintenance is stale — last tick ${staleSeconds}s ago`, { status: 500 }
        );
      }
      return new Response(`squashbot is running — last maintenance tick ${staleSeconds}s ago`);
    } catch (error) {
      // The root is public and unauthenticated, so the detail stays in the
      // log: a database error message can name tables, bindings, or SQL.
      console.log(`Health check database read failed: ${error.stack || error}`);
      return new Response('squashbot database check failed', { status: 500 });
    }
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil((async () => {
      const maintenance = await runScheduledMaintenance(env, runMaintenance,
        (env, now) => Promise.all([pruneBookingDrafts(env, now), pruneDebtDrafts(env, now)]));
      if (!maintenance.ok) {
        console.log(`Maintenance heartbeat withheld: ${maintenance.failures.join('; ')}`);
        return;
      }
      // Stamped only after a full pass, so staleness at the root measures the
      // whole cron path — a sweep that hangs holds the beat back with it.
      await env.DB.prepare(
        `INSERT INTO heartbeat (id, beat_at) VALUES (1, ?)
         ON CONFLICT(id) DO UPDATE SET beat_at = excluded.beat_at`
      ).bind(Date.now()).run();
    })());
  },

  async queue(batch, env) {
    for (const message of batch.messages) {
      try {
        if (message.body?.type === 'slot-receipt') {
          await recoverSlotReceipt(env, message.body, notifyRosterOfChange, refreshReminders, updateBoard);
        } else if (String(message.body?.type || '').startsWith('private-notice-')) {
          await consumePrivateNoticeRecovery(env, message.body, notifyRosterOfChange);
        } else {
          await consumeReminderRecovery(env, message.body);
        }
        message.ack();
      } catch (error) {
        console.log(`Recovery job ${message.id} failed: ${error.stack || error}`);
        message.retry({ delaySeconds: 60 });
      }
    }
  },
};
