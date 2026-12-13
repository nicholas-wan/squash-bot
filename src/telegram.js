// The one dismiss button. Every private note carries it, so nobody has to wait
// for the end-of-day sweep to be rid of a message they have read. The callback
// handler in index.js matches the callback_data string exactly, which is why
// every site shares this literal.
export const OK_MARKUP = { inline_keyboard: [[{ text: '👍 OK', callback_data: 'sb:ok' }]] };

// Bounded, because a fetch that never resolves is worse than one that fails:
// it dies with the isolate's grace period, past every catch — no log, no
// error reply, half-written state, and a person staring at a bot that said
// nothing. Fifteen seconds is far beyond any healthy Telegram round trip.
// A call somebody is waiting on before anything else can happen — the
// membership check in front of a Mini App screen — passes a shorter
// `timeoutMs`, so a stalled lookup turns into "try again" while they still
// have the screen in front of them.
const TELEGRAM_TIMEOUT_MS = 15 * 1000;

// A call cut off by that bound may still have reached Telegram: the request
// went, only the answer never came. timedOut marks it, so a private send that
// timed out is never repeated, and never handed to the group instead.
const isTimeout = (error) => Boolean(error
  && (error.name === 'TimeoutError' || error.name === 'AbortError'));

// A 429 that says how long to wait is waited out once, when the wait is short
// enough to fit inside a request. A longer one, or one without retry_after,
// is returned as before and left to the caller's own retry. The bound covers
// the whole call, wait and retry included, so a call with a short bound of its
// own never takes longer than that bound.
const MAX_RATE_LIMIT_WAIT_S = 3;

export async function telegram(env, method, body, { timeoutMs = TELEGRAM_TIMEOUT_MS } = {}) {
  if (!env.BOT_TOKEN) return { ok: false, description: 'BOT_TOKEN is missing' };
  const multipart = body instanceof FormData;
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 0; ; attempt += 1) {
    let data;
    try {
      const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN.trim()}/${method}`, {
        method: 'POST',
        headers: multipart ? {} : { 'Content-Type': 'application/json' },
        body: multipart ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
      });
      data = await response.json();
      if (typeof data?.ok !== 'boolean' || (data.ok && data.result == null)) {
        return { ok: false, transportError: true, description: 'Invalid Telegram response' };
      }
    } catch (error) {
      console.log(`Telegram ${method} failed: ${error}`);
      // A network or decoding failure can follow a request Telegram already
      // accepted. Keep it distinct from a definite Bot API rejection and from
      // local preflight failures such as a missing token.
      return { ok: false, description: String(error), timedOut: isTimeout(error), transportError: true };
    }
    const wait = Number(data && data.parameters && data.parameters.retry_after);
    if (data && data.error_code === 429 && attempt === 0
      && wait > 0 && wait <= MAX_RATE_LIMIT_WAIT_S && Date.now() + wait * 1000 < deadline) {
      await new Promise((resolve) => setTimeout(resolve, wait * 1000));
      continue;
    }
    if (!data || !data.ok) {
      console.log(`Telegram ${method} failed: ${JSON.stringify(data)}`);
      return data || { ok: false, description: 'Empty answer from Telegram' };
    }
    return data;
  }
}

export async function setBotProfilePhoto(env, imageUrl) {
  if (!env.BOT_TOKEN) return { ok: false, description: 'BOT_TOKEN is missing' };
  try {
    const imageResponse = await fetch(imageUrl);
    if (!imageResponse.ok) {
      return { ok: false, description: `Could not download profile photo (${imageResponse.status})` };
    }
    const form = new FormData();
    form.append('photo', JSON.stringify({ type: 'static', photo: 'attach://profile_photo' }));
    form.append('profile_photo', new Blob([await imageResponse.arrayBuffer()], {
      type: 'image/jpeg',
    }), 'squashbot-logo.jpg');
    const response = await fetch(
      `https://api.telegram.org/bot${env.BOT_TOKEN.trim()}/setMyProfilePhoto`,
      { method: 'POST', body: form }
    );
    return await response.json();
  } catch (error) {
    return { ok: false, description: String(error) };
  }
}

export function sendMessage(env, chatId, html, {
  silent = false, replyMarkup = null, replyTo = null,
  receiverUserId = null, callbackQueryId = null, replyToEphemeral = null,
} = {}) {
  const body = {
    chat_id: chatId, text: html, parse_mode: 'HTML', disable_notification: silent,
  };
  if (replyMarkup) body.reply_markup = replyMarkup;
  if (replyTo) body.reply_parameters = { message_id: replyTo };
  if (replyToEphemeral) body.reply_parameters = { ephemeral_message_id: replyToEphemeral };
  // Bot API 10.3 moved these two out of sendMessage's own parameters.
  if (receiverUserId || callbackQueryId) {
    body.ephemeral_message_parameters = {
      ...(receiverUserId ? { receiver_user_id: receiverUserId } : {}),
      ...(callbackQueryId ? { callback_query_id: callbackQueryId } : {}),
    };
  }
  return telegram(env, 'sendMessage', body);
}

export function editMessage(env, chatId, messageId, html, replyMarkup = null) {
  const body = {
    chat_id: chatId, message_id: messageId, text: html, parse_mode: 'HTML',
  };
  if (replyMarkup) body.reply_markup = replyMarkup;
  return telegram(env, 'editMessageText', body);
}

export function editReplyMarkup(env, chatId, messageId, replyMarkup) {
  return telegram(env, 'editMessageReplyMarkup', {
    chat_id: chatId, message_id: messageId, reply_markup: replyMarkup,
  });
}

export function replacePrivateButtons(env, chatId, userId, messageId, markup) {
  return telegram(env, 'editEphemeralMessageReplyMarkup', {
    chat_id: chatId, receiver_user_id: userId, ephemeral_message_id: messageId, reply_markup: markup,
  });
}

export function editEphemeralMessage(env, chatId, receiverUserId, ephemeralMessageId, html, replyMarkup = null) {
  const body = {
    chat_id: chatId,
    receiver_user_id: receiverUserId,
    ephemeral_message_id: ephemeralMessageId,
    text: html,
    parse_mode: 'HTML',
  };
  if (replyMarkup) body.reply_markup = replyMarkup;
  return telegram(env, 'editEphemeralMessageText', body);
}

export function deleteEphemeralMessage(env, chatId, receiverUserId, ephemeralMessageId) {
  return telegram(env, 'deleteEphemeralMessage', {
    chat_id: chatId,
    receiver_user_id: receiverUserId,
    ephemeral_message_id: ephemeralMessageId,
  });
}

export function deleteMessage(env, chatId, messageId) {
  return telegram(env, 'deleteMessage', { chat_id: chatId, message_id: messageId });
}

// Telegram saying a delete is finished with: the message is gone, can never be
// deleted, or the bot can no longer reach the chat. Anything else (a timeout, a
// 429, a 5xx) is worth another try.
export const DELETE_SETTLED =
  /message.*not found|MESSAGE_NOT_FOUND|MESSAGE_ID_INVALID|can.t be deleted|chat not found|forbidden|upgraded to a supergroup/i;

// Takes down the public copy of a message meant for one person. A delete that
// fails for now goes on the cleanup sweep, so private content cannot stay in
// the group because of one bad moment.
export async function removePublicCopy(env, chatId, messageId) {
  const removed = await deleteMessage(env, chatId, messageId);
  if (removed.ok || DELETE_SETTLED.test(String(removed.description || ''))) return removed;
  const now = Date.now();
  try {
    await env.DB.prepare(
      `INSERT INTO sent_messages
        (chat_id, receiver_user_id, message_id, is_ephemeral, delete_after, created_at)
       VALUES (?, NULL, ?, 0, ?, ?)`
    ).bind(chatId, messageId, now, now).run();
  } catch (error) {
    console.log(`Could not queue public copy ${chatId}/${messageId} for removal: ${error.stack || error}`);
  }
  return removed;
}

export function pinMessage(env, chatId, messageId) {
  return telegram(env, 'pinChatMessage', {
    chat_id: chatId, message_id: messageId, disable_notification: true,
  });
}

export function unpinMessage(env, chatId, messageId) {
  return telegram(env, 'unpinChatMessage', { chat_id: chatId, message_id: messageId });
}

// The first answer to a tap can ride back on the webhook's own HTTP response
// instead of costing a separate round trip to api.telegram.org — the Bot API
// allows one method call as the webhook reply ("Making requests when getting
// updates"), and that round trip is the whole toast latency: the API is served
// from Amsterdam, a quarter second away from this worker. The webhook route
// arms a capture before handling starts; the first answerCallback for that id
// resolves it, and every later answer — or any answer with no arm, as in tests
// and re-answers — travels over HTTPS exactly as before. Keyed by callback id,
// which Telegram makes unique per tap, so two updates being handled in one
// isolate cannot take each other's answers.
const webhookAnswers = new Map();

export function armWebhookAnswer(callbackId) {
  let capture;
  const promise = new Promise((resolve) => { capture = resolve; });
  webhookAnswers.set(callbackId, capture);
  return {
    promise,
    // Arming must always be undone: an id whose answer never comes would leak,
    // and once the webhook has been answered without the toast, the eventual
    // answer has to fall back to HTTPS rather than resolve a response nobody
    // is waiting on. Resolving twice is a no-op, so disarming after a capture
    // is harmless.
    disarm() {
      webhookAnswers.delete(callbackId);
      capture(null);
    },
  };
}

export function answerCallback(env, callbackId, text = '', showAlert = false) {
  const capture = webhookAnswers.get(callbackId);
  if (capture) {
    webhookAnswers.delete(callbackId);
    capture({
      method: 'answerCallbackQuery',
      callback_query_id: callbackId, text, show_alert: showAlert,
    });
    // Telegram never reports the outcome of a method returned on the webhook,
    // so success is asserted rather than known — the same blindness every
    // fired-and-forgotten HTTPS answer already has in practice.
    return Promise.resolve({ ok: true, result: true });
  }
  return telegram(env, 'answerCallbackQuery', {
    callback_query_id: callbackId, text, show_alert: showAlert,
  });
}

// The bot's own @username, for telling "/tab@squashbot" apart from a command
// aimed at some other bot in the same group. getMe never changes for a token,
// so one answer is kept per isolate. A failed lookup leaves the command alone.
const botUsernames = new Map();

export async function botUsername(env) {
  const token = env.BOT_TOKEN ? env.BOT_TOKEN.trim() : '';
  if (!token) return null;
  if (botUsernames.has(token)) return botUsernames.get(token);
  const me = await telegram(env, 'getMe', {});
  const username = me.ok && me.result && me.result.username
    ? String(me.result.username).toLowerCase() : null;
  if (username) botUsernames.set(token, username);
  return username;
}

// The bot's own numeric id is the part of its token before the colon, so it
// needs no getMe round trip.
export function botId(env) {
  const id = Number(String(env.BOT_TOKEN || '').trim().split(':')[0]);
  return Number.isFinite(id) && id > 0 ? id : null;
}

export function clearBotUsernameCache() {
  botUsernames.clear();
}

export function escapeHtml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function mentionHtml(userId, name) {
  const safeName = escapeHtml(name || 'Player');
  return userId ? `<a href="tg://user?id=${userId}">${safeName}</a>` : safeName;
}
