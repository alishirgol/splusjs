import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { once } from 'node:events';

export const DEFAULT_BASE_URL = 'https://api.splus.ir';
export const MAX_DOWNLOAD_SIZE = 20 * 1024 * 1024;
export const MAX_MESSAGE_LENGTH = 4096;
export const WEBHOOK_PORTS = [443, 80, 88, 8443];

export class SplusError extends Error {
  constructor(message, code = 0, response = null, retryAfter = 0) {
    super(code ? `[${code}] ${message}` : message);
    this.name = 'SplusError';
    this.description = message;
    this.code = code;
    this.response = response;
    this.retryAfter = retryAfter;
  }
}

export class TimeoutError extends Error {
  constructor(message = 'timed out waiting for reply') {
    super(message);
    this.name = 'TimeoutError';
  }
}

export const isRateLimited = (err) => err instanceof SplusError && err.code === 429;
export const isForbidden = (err) => err instanceof SplusError && err.code === 403;
export const isNotModified = (err) =>
  err instanceof SplusError && err.code === 400 && err.description.toLowerCase().includes('not modified');

export const idString = (v) => (v === undefined || v === null ? '' : String(v));

const RETRY_SAFE_METHODS = new Set([
  'getme', 'getupdates', 'getfile', 'getchat', 'getchatmember',
  'getchatadministrators', 'getuserprofilephotos', 'getwebhookinfo',
  'getmycommands', 'getstickerset', 'getchatmemberscount',
]);

const BIG_ID_PARSE = /("[A-Za-z_]*id"\s*:\s*)(-?\d{16,})(?=\s*[,}\]])/g;
const BIG_ID_STRINGIFY = /("[A-Za-z_]*id"\s*:\s*)"(-?\d{16,})"/g;

function parseJSON(text) {
  return JSON.parse(text.replace(BIG_ID_PARSE, '$1"$2"'));
}

function stringifyJSON(value) {
  // JSON.stringify cannot serialize BigInt; IDs are restored as JSON numbers below.
  return JSON.stringify(value, (_key, item) =>
    typeof item === 'bigint' ? item.toString() : item,
  ).replace(BIG_ID_STRINGIFY, '$1$2');
}

function clean(params) {
  const out = {};
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== undefined && v !== null) out[k] = v;
  }
  return out;
}

function formValue(v) {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  return stringifyJSON(v);
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted || ms <= 0) return resolve();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function backoff(attempt) {
  const d = Math.min(500 * 2 ** Math.min(attempt, 6), 30000);
  return d + Math.random() * (d / 2);
}

function truncate(s, max) {
  const chars = Array.from(s);
  return chars.length <= max ? s : chars.slice(0, max).join('');
}

class Spacer {
  constructor(intervalMs) {
    this.interval = intervalMs;
    this.next = 0;
  }

  async wait(signal) {
    const now = Date.now();
    const at = Math.max(this.next, now);
    this.next = at + this.interval;
    await sleep(at - now, signal);
  }

  idle(now) {
    return this.next < now - 60000;
  }
}

class Shard {
  constructor(handler, limit, onError = () => {}) {
    this.handler = handler;
    this.limit = Math.max(1, limit);
    this.onError = onError;
    this.queue = [];
    this.running = false;
    this.closed = false;
    this.spaceWaiters = [];
    this.idleWaiters = [];
  }

  async push(update) {
    while (this.queue.length >= this.limit && !this.closed) {
      await new Promise((resolve) => this.spaceWaiters.push(resolve));
    }
    if (this.closed) return false;

    this.queue.push(update);
    if (!this.running) void this.#run();
    return true;
  }

  async #run() {
    if (this.running) return;
    this.running = true;

    try {
      while (this.queue.length) {
        const update = this.queue.shift();
        this.spaceWaiters.shift()?.();
        try {
          await this.handler(update);
        } catch (error) {
          try {
            this.onError(error, update);
          } catch (loggingError) {
            console.error('Splus worker error:', error, 'Logging error:', loggingError);
          }
        }
      }
    } finally {
      this.running = false;
      if (this.queue.length && !this.closed) void this.#run();
      if (!this.busy()) {
        for (const resolve of this.idleWaiters.splice(0)) resolve();
      }
    }
  }

  close() {
    this.closed = true;
    for (const resolve of this.spaceWaiters.splice(0)) resolve();
    if (this.queue.length && !this.running) void this.#run();
    if (!this.busy()) {
      for (const resolve of this.idleWaiters.splice(0)) resolve();
    }
  }

  waitForIdle() {
    if (!this.busy()) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  busy() {
    return this.running || this.queue.length > 0;
  }
}

class Pool {
  constructor(bot) {
    this.bot = bot;
    this.closed = false;
    const n = Math.max(1, bot.workers > 0 ? Math.floor(bot.workers) : 8);
    const q = Math.max(1, bot.queueSize > 0 ? Math.floor(bot.queueSize) : 64);
    this.shards = Array.from(
      { length: n },
      () => new Shard((u) => bot._processUpdate(u), q, (err) => bot._log(`worker error: ${err?.stack || err}`)),
    );
  }

  async submit(update) {
    if (this.closed) return false;
    if (this.bot._tryWaiter(update)) return true;
    const key = updateChatKey(update);
    const hash = crypto.createHash('md5').update(key).digest().readUInt32BE(0);
    return this.shards[hash % this.shards.length].push(update);
  }

  async stop(timeoutMs = 10000) {
    if (!this.closed) {
      this.closed = true;
      for (const shard of this.shards) shard.close();
    }

    const drain = Promise.all(this.shards.map((shard) => shard.waitForIdle()));
    if (!(timeoutMs > 0)) return drain;

    let timer;
    await Promise.race([
      drain,
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
  }
}

function updateChatKey(u) {
  if (u.message) return idString(u.message.chat?.id);
  if (u.edited_message) return idString(u.edited_message.chat?.id);
  if (u.callback_query) {
    const cq = u.callback_query;
    return idString(cq.message?.chat?.id ?? cq.from?.id);
  }
  return idString(u.update_id);
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

export const fromPath = (p) => ({ source: p, kind: 'path' });
export const fromUrl = (url) => ({ source: url, kind: 'remote' });
export const fromId = (fileId) => ({ source: fileId, kind: 'remote' });
export const fromBytes = (name, data) => ({ name, source: data });
export const fromStream = (name, stream) => ({ name, source: stream });

async function toBlob(file, field) {
  let name = file.name;
  let data = file.source;

  if (typeof data === 'string') {
    name ||= path.basename(data);
    data = await fs.promises.readFile(data);
  } else if (data instanceof Uint8Array) {
    // Buffer is a Uint8Array
  } else if (data && typeof data[Symbol.asyncIterator] === 'function') {
    if (!name && data.path) name = path.basename(String(data.path));
    const chunks = [];
    for await (const chunk of data) chunks.push(Buffer.from(chunk));
    data = Buffer.concat(chunks);
  } else {
    throw new Error(`unsupported file source for "${field}"`);
  }

  if (data.byteLength === 0) {
    throw new Error(`file source for \"${field}\" is empty`);
  }

  return { blob: new Blob([data]), name: name || field };
}

function detectMediaKind(file) {
  let name = file.name || (typeof file.source === 'string' ? file.source : '');
  name = name.split(/[?#]/)[0];
  switch (path.extname(name).toLowerCase()) {
    case '.jpg':
    case '.jpeg':
    case '.png':
    case '.webp':
      return 'photo';
    case '.gif':
      return 'animation';
    case '.mp4':
    case '.mov':
    case '.mkv':
    case '.webm':
      return 'video';
    case '.mp3':
    case '.m4a':
    case '.wav':
    case '.flac':
      return 'audio';
    case '.ogg':
    case '.oga':
    case '.opus':
      return 'voice';
    default:
      return 'document';
  }
}

// ---------------------------------------------------------------------------
// Message helpers
// ---------------------------------------------------------------------------

export function parseCommand(text, botUsername = '') {
  if (typeof text !== 'string' || !text.startsWith('/')) return null;
  const fields = text.trim().split(/\s+/);
  if (!fields.length) return null;

  const first = fields[0].slice(1);
  const at = first.indexOf('@');
  const name = at >= 0 ? first.slice(0, at) : first;
  const target = at >= 0 ? first.slice(at + 1) : '';

  if (!name) return null;
  if (at >= 0 && botUsername && target.toLowerCase() !== botUsername.toLowerCase()) return null;

  return { command: name.toLowerCase(), args: fields.slice(1) };
}

function mediaInfo(m) {
  if (Array.isArray(m.photo) && m.photo.length) {
    let best = m.photo[0];
    for (const p of m.photo.slice(1)) {
      const ps = p.file_size || 0;
      const bs = best.file_size || 0;
      if (ps > bs || (ps === bs && (p.width || 0) * (p.height || 0) > (best.width || 0) * (best.height || 0))) {
        best = p;
      }
    }
    return { kind: 'photo', info: best };
  }
  for (const kind of ['document', 'video', 'audio', 'voice', 'animation', 'video_note', 'sticker']) {
    if (m[kind]) return { kind, info: m[kind] };
  }
  return { kind: '', info: null };
}

export const message = {
  content: (m) => m.text || m.caption || '',
  time: (m) => new Date(m.date * 1000),
  isCommand: (m) => parseCommand(m.text) !== null,
  command: (m) => parseCommand(m.text)?.command ?? '',
  args: (m) => parseCommand(m.text)?.args ?? [],
  mediaType: (m) => mediaInfo(m).kind,
  fileId: (m) => mediaInfo(m).info?.file_id ?? '',
};

export const user = {
  fullName: (u) => `${u?.first_name ?? ''} ${u?.last_name ?? ''}`.trim(),
  idString: (u) => idString(u?.id),
};

export const chat = {
  idString: (c) => idString(c?.id),
  isPrivate: (c) => c?.type === 'private',
  isGroup: (c) => c?.type === 'group' || c?.type === 'supergroup',
};

// ---------------------------------------------------------------------------
// Message options, keyboards, text escaping
// ---------------------------------------------------------------------------

export const optHTML = () => ({ parseMode: 'HTML' });
export const optMarkdown = () => ({ parseMode: 'MarkdownV2' });
export const optKeyboard = (markup) => ({ replyMarkup: markup });
export const optReplyTo = (id) => ({ replyToMessageId: id, allowSendingWithoutReply: true });
export const optNoPreview = () => ({ disableWebPagePreview: true });

export function mergeOpts(...opts) {
  const out = {};
  for (const o of opts) {
    if (!o) continue;
    for (const [k, v] of Object.entries(o)) {
      if (v === undefined || v === null || v === '') continue;
      if (k === 'replyToMessageId' && !v) continue;
      out[k] = v;
    }
  }
  return out;
}

function optsToParams(o, forSend) {
  const p = {};
  if (o.parseMode) p.parse_mode = o.parseMode;
  if (o.entities) p.entities = o.entities;
  if (o.replyMarkup) p.reply_markup = o.replyMarkup;
  if (o.disableWebPagePreview !== undefined) p.disable_web_page_preview = o.disableWebPagePreview;
  if (forSend) {
    if (o.replyToMessageId) p.reply_to_message_id = o.replyToMessageId;
    if (o.allowSendingWithoutReply !== undefined) p.allow_sending_without_reply = o.allowSendingWithoutReply;
  }
  return p;
}

export const btn = (text, data) => ({ text, callback_data: data });
export const urlBtn = (text, url) => ({ text, url });

export function newButton(text, callbackData = '', url = '') {
  if (callbackData && Buffer.byteLength(callbackData) > 64) {
    throw new Error('callback_data exceeds 64 bytes');
  }
  const b = { text };
  if (callbackData) b.callback_data = callbackData;
  if (url) b.url = url;
  return b;
}

export const inlineKeyboard = (...rows) => ({ inline_keyboard: rows });
export const inlineRow = (...btns) => ({ inline_keyboard: [btns] });

export function inlineGrid(cols, ...btns) {
  const size = cols > 0 ? cols : 1;
  const rows = [];
  for (let i = 0; i < btns.length; i += size) rows.push(btns.slice(i, i + size));
  return { inline_keyboard: rows };
}

export const addRow = (kb, ...btns) => ({ inline_keyboard: [...kb.inline_keyboard, btns] });

export const confirmKeyboard = (yesText, yesData, noText, noData) =>
  inlineRow(btn(yesText, yesData), btn(noText, noData));

export const callbackData = (prefix, ...parts) => [prefix, ...parts].join(':');

export function parseCallbackData(data) {
  const [prefix, ...args] = String(data).split(':');
  return { prefix, args };
}

export function paginationRow(prefix, page, totalPages) {
  const row = [];
  if (page > 1) row.push(btn('◀️', callbackData(prefix, page - 1)));
  row.push(btn(`${page}/${totalPages}`, callbackData(prefix, 'noop')));
  if (page < totalPages) row.push(btn('▶️', callbackData(prefix, page + 1)));
  return row;
}

export const replyKeyboard = (rows, { resize = true, oneTime = false, placeholder = '' } = {}) => ({
  keyboard: rows,
  resize_keyboard: resize,
  one_time_keyboard: oneTime,
  ...(placeholder ? { input_field_placeholder: placeholder } : {}),
});

export const textKeyboard = (...rows) =>
  replyKeyboard(rows.map((row) => row.map((text) => ({ text }))));

export const contactRequestKeyboard = (label) =>
  replyKeyboard([[{ text: label, request_contact: true }]], { oneTime: true });

export const locationRequestKeyboard = (label) =>
  replyKeyboard([[{ text: label, request_location: true }]], { oneTime: true });

export const hideKeyboard = () => ({ remove_keyboard: true });

export function escapeHTML(text) {
  return String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function escapeMarkdownV2(text) {
  return String(text).replace(/[_*[\]()~`>#+\-=|{}.!\\]/g, '\\$&');
}

export function splitText(text, limit = MAX_MESSAGE_LENGTH) {
  const chars = Array.from(text);
  if (chars.length <= limit) return [text];

  const parts = [];
  let rest = chars;

  while (rest.length) {
    if (rest.length <= limit) {
      parts.push(rest.join(''));
      break;
    }

    let cut = limit;
    const window = rest.slice(0, limit);
    const nl = window.lastIndexOf('\n');
    const sp = window.lastIndexOf(' ');

    if (nl > limit / 2) cut = nl + 1;
    else if (sp > limit / 2) cut = sp + 1;

    parts.push(rest.slice(0, cut).join(''));
    rest = rest.slice(cut);
  }

  return parts.filter((p) => p.trim() !== '');
}

// ---------------------------------------------------------------------------
// Ctx and middleware
// ---------------------------------------------------------------------------

export class Ctx {
  constructor(bot, update) {
    this.bot = bot;
    this.update = update;
    this.message = null;
    this.callback = null;
    this.edited = false;
    this._store = new Map();
  }

  get chatId() {
    if (this.message) return this.message.chat?.id;
    if (this.callback) return this.callback.from?.id;
    return undefined;
  }

  get sender() {
    if (this.callback) return this.callback.from ?? {};
    return this.message?.from ?? {};
  }

  get userId() {
    return this.sender.id;
  }

  get text() {
    return this.message ? message.content(this.message) : '';
  }

  get data() {
    return this.callback?.data ?? '';
  }

  get command() {
    return parseCommand(this.text, this.bot.username)?.command ?? '';
  }

  get args() {
    return parseCommand(this.text, this.bot.username)?.args ?? [];
  }

  get argString() {
    const t = this.text.trim();
    const m = t.search(/\s/);
    return m >= 0 ? t.slice(m + 1).trim() : '';
  }

  set(key, value) {
    this._store.set(key, value);
  }

  get(key) {
    return this._store.get(key);
  }

  send(text, ...opts) {
    return this.bot.sendText(this.chatId, text, ...opts);
  }

  reply(text, ...opts) {
    if (!this.message) throw new Error('no message in this update');
    return this.bot.replyText(this.message, text, ...opts);
  }

  replyHTML(text, ...opts) {
    return this.reply(text, optHTML(), ...opts);
  }

  sendFile(file, caption = '') {
    return this.bot.sendFile(this.chatId, file, caption);
  }

  edit(text, ...opts) {
    if (!this.message) throw new Error('no message in this update');
    return this.bot.editText(this.message.chat.id, this.message.message_id, text, ...opts);
  }

  editKeyboard(markup) {
    if (!this.message) throw new Error('no message in this update');
    return this.bot.editKeyboard(this.message.chat.id, this.message.message_id, markup);
  }

  delete() {
    if (!this.message) throw new Error('no message in this update');
    return this.bot.deleteMessage(this.message.chat.id, this.message.message_id);
  }

  answer(text = '', alert = false) {
    if (!this.callback) throw new Error('not a callback update');
    return this.bot.answerCallback(this.callback.id, text, alert);
  }

  typing() {
    return this.bot.typing(this.chatId).catch(() => {});
  }

  ask(prompt, timeoutMs = 0) {
    return this.bot.ask(this.chatId, this.userId, prompt, timeoutMs);
  }
}

export const logging = () => (next) => async (c) => {
  const start = Date.now();
  let error = null;
  try {
    return await next(c);
  } catch (e) {
    error = e;
    throw e;
  } finally {
    c.bot._log(`update=${c.update.update_id} user=${idString(c.userId)} took=${Date.now() - start}ms err=${error ?? 'null'}`);
  }
};

export const allowUsers = (...ids) => {
  const set = new Set(ids.map(String));
  return (next) => (c) => (set.has(idString(c.userId)) ? next(c) : undefined);
};

export const onlyPrivate = () => (next) => (c) =>
  c.message && chat.isPrivate(c.message.chat) ? next(c) : undefined;

// ---------------------------------------------------------------------------
// Bot
// ---------------------------------------------------------------------------

export class Bot {
  constructor(token, options = {}) {
    this.token = token;
    this.baseUrl = (options.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.timeout = options.timeout ?? 30000;
    this.retries = Math.max(0, options.retries ?? 2);
    this.autoAnswer = options.autoAnswer ?? true;
    this.logger = options.logger ?? null;
    this.workers = options.workers ?? 8;
    this.queueSize = options.queueSize ?? 64;
    this.shutdownTimeout = options.shutdownTimeout ?? 10000;
    this.debug = options.debug ?? false;
    this.perChat = options.minChatInterval ?? 0;
    this.global = options.globalRate > 0 ? new Spacer(1000 / options.globalRate) : null;

    this.username = '';
    this._me = null;
    this._offset = 0;
    this._running = false;
    this._abort = null;
    this._answered = new Set();
    this._waiters = new Map();
    this._chatSpacers = new Map();

    this._messageHandlers = [];
    this._commands = new Map();
    this._callbacks = [];
    this._updateHandlers = [];

    this._middleware = [];
    this._routes = [];
    this._onError = null;
  }

  _log(msg) {
    const safe = this._redact(msg);
    if (!this.logger) {
      console.error(safe);
      return;
    }
    (typeof this.logger === 'function' ? this.logger : (m) => this.logger.log(m))(safe);
  }

  _isRetrySafe(method) {
    return RETRY_SAFE_METHODS.has(String(method).toLowerCase());
  }

  _debug(msg) {
    if (this.debug) this._log(msg);
  }

  _redact(s) {
    return this.token ? String(s).replaceAll(this.token, '<token>') : String(s);
  }

  _endpoint(method) {
    return `${this.baseUrl}/bot${this.token}/${method}`;
  }

  // ----- low-level call -----------------------------------------------------

  async _throttle(method, params) {
    if (!this.global && this.perChat <= 0) return;
    const m = method.toLowerCase();
    if (m === 'sendchataction') return;
    if (!/^(send|edit|copy|forward)/.test(m)) return;

    if (this.global) await this.global.wait();

    if (this.perChat > 0 && params.chat_id !== undefined) {
      const key = idString(params.chat_id);
      if (this._chatSpacers.size > 4096) {
        const now = Date.now();
        for (const [k, s] of this._chatSpacers) if (s.idle(now)) this._chatSpacers.delete(k);
      }
      let spacer = this._chatSpacers.get(key);
      if (!spacer) {
        spacer = new Spacer(this.perChat);
        this._chatSpacers.set(key, spacer);
      }
      await spacer.wait();
    }
  }

  async _roundTrip(method, body, headers, extraTimeout, signal) {
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    if (signal) {
      if (signal.aborted) ac.abort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    let timedOut = false;
    const total = this.timeout > 0 ? this.timeout + extraTimeout : 0;
    const timer = total
      ? setTimeout(() => {
          timedOut = true;
          ac.abort();
        }, total)
      : null;

    const start = Date.now();
    try {
      const res = await fetch(this._endpoint(method), { method: 'POST', headers, body, signal: ac.signal });
      const text = await res.text();
      this._debug(`${method} -> HTTP ${res.status} (${Date.now() - start}ms)`);
      return { status: res.status, text };
    } catch (err) {
      if (signal?.aborted) throw err;
      const e = new Error(this._redact(timedOut ? 'request timed out' : err?.cause?.message || err.message));
      e.transient = timedOut || isTransientError(err);
      e.network = true;
      throw e;
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async call(method, params = {}, { files = null, extraTimeout = 0, signal } = {}) {
    params = clean(params);
    await this._throttle(method, params);

    let body;
    const headers = {};

    if (files && Object.keys(files).length) {
      const form = new FormData();
      for (const [k, v] of Object.entries(params)) form.append(k, formValue(v));
      let size = 0;
      for (const [field, file] of Object.entries(files)) {
        const { blob, name } = await toBlob(file, field);
        size += blob.size;
        form.append(field, blob, name);
      }
      body = form;
      extraTimeout += Math.floor(size / (256 * 1024)) * 1000;
    } else {
      body = stringifyJSON(params);
      headers['Content-Type'] = 'application/json';
    }

    const retrySafe = this._isRetrySafe(method);

    for (let attempt = 0; ; attempt++) {
      let failure = null;
      let retryIn = 0;
      let res = null;

      try {
        res = await this._roundTrip(method, body, headers, extraTimeout, signal);
      } catch (err) {
        if (signal?.aborted || !err.network) throw err;
        failure = new SplusError(`network error: ${err.message}`);
        if (!err.transient || !retrySafe) throw failure;
        retryIn = backoff(attempt);
      }

      if (!failure) {
        const parsed = this._parse(res.status, res.text);
        if (!parsed.error) return parsed.value;

        failure = parsed.error;
        if (failure.code === 429) {
          retryIn = failure.retryAfter > 0
            ? failure.retryAfter * 1000 + 500
            : backoff(attempt);
        } else if (failure.code >= 500 && retrySafe) {
          retryIn = backoff(attempt);
        } else {
          throw failure;
        }
      }

      if (attempt >= this.retries || retryIn > 60000) throw failure;

      this._debug(`${method} failed (${failure.message}), retrying in ${Math.round(retryIn)}ms`);
      await sleep(retryIn, signal);
      if (signal?.aborted) throw new Error('aborted');
    }
  }

  _parse(status, text) {
    let payload;
    try {
      payload = parseJSON(text);
    } catch {
      return {
        error: new SplusError(`invalid response (HTTP ${status}): ${truncate(text, 200)}`, status),
      };
    }

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return { error: new SplusError(`invalid response (HTTP ${status}): expected a JSON object`, status) };
    }

    if (payload.ok === true) return { value: payload.result };

    return {
      error: new SplusError(
        payload.description || 'unknown error',
        payload.error_code || status,
        payload,
        payload.parameters?.retry_after || 0,
      ),
    };
  }

  // ----- handler registration (simple style) --------------------------------

  onMessage(handler) {
    this._messageHandlers.push({ new: true, edited: false, handler });
  }

  onEditedMessage(handler) {
    this._messageHandlers.push({ new: false, edited: true, handler });
  }

  onAnyMessage(handler) {
    this._messageHandlers.push({ new: true, edited: true, handler });
  }

  onMessageFiltered({ new: isNew = false, edited = false } = {}, handler) {
    if (!handler || (!isNew && !edited)) return;
    this._messageHandlers.push({ new: isNew, edited, handler });
  }

  onCommand(command, handler) {
    this._commands.set(command.replace(/^\/+/, '').toLowerCase(), handler);
  }

  onCallback(handler) {
    this._callbacks.push(handler);
  }

  onUpdate(handler) {
    this._updateHandlers.push(handler);
  }

  // ----- router (Ctx style) -------------------------------------------------

  use(...mw) {
    this._middleware.push(...mw);
  }

  onError(fn) {
    this._onError = fn;
  }

  cmd(name, handler) {
    this._routes.push({ kind: 'command', name: name.replace(/^\/+/, '').toLowerCase(), handler });
  }

  text(handler) {
    this._routes.push({ kind: 'text', handler });
  }

  hears(pattern, handler) {
    this._routes.push({ kind: 'hears', re: pattern instanceof RegExp ? pattern : new RegExp(pattern), handler });
  }

  media(handler) {
    this._routes.push({ kind: 'media', handler });
  }

  action(prefix, handler) {
    this._routes.push({ kind: 'action', name: prefix, handler });
  }

  edited(handler) {
    this._routes.push({ kind: 'edited', handler });
  }

  _matchMessage(msg) {
    const parsed = parseCommand(msg.text, this.username);
    if (parsed) {
      const r = this._routes.find((x) => x.kind === 'command' && x.name === parsed.command);
      if (r) return r.handler;
    }

    const content = message.content(msg);

    for (const r of this._routes) {
      if (r.kind === 'hears') {
        r.re.lastIndex = 0;
        if (r.re.test(content)) return r.handler;
      } else if (r.kind === 'text') {
        if (msg.text) return r.handler;
      } else if (r.kind === 'media') {
        if (message.mediaType(msg)) return r.handler;
      }
    }

    return null;
  }

  async _dispatch(update) {
    if (!this._routes.length) return;

    const c = new Ctx(this, update);
    let handler = null;

    if (update.callback_query) {
      c.callback = update.callback_query;
      c.message = update.callback_query.message ?? null;
      const data = update.callback_query.data ?? '';
      handler = this._routes.find((r) => r.kind === 'action' && data.startsWith(r.name))?.handler ?? null;
    } else if (update.edited_message) {
      c.message = update.edited_message;
      c.edited = true;
      handler = this._routes.find((r) => r.kind === 'edited')?.handler ?? null;
    } else if (update.message) {
      c.message = update.message;
      handler = this._matchMessage(update.message);
    }

    if (!handler) return;

    let h = handler;
    for (let i = this._middleware.length - 1; i >= 0; i--) h = this._middleware[i](h);

    try {
      await h(c);
    } catch (err) {
      if (this._onError) {
        try {
          await this._onError(c, err);
        } catch (handlerError) {
          this._log(`error handler failed: ${handlerError?.stack || handlerError}`);
          this._log(`original handler error: ${err?.stack || err}`);
        }
      } else {
        this._log(`handler error: ${err?.stack || err}`);
      }
    }
  }

  // ----- update processing --------------------------------------------------

  _tryWaiter(update) {
    const m = update.message;
    if (!m || (m.text || '').startsWith('/')) return false;

    const key = `${idString(m.chat?.id)}|${idString(m.from?.id)}`;
    const waiter = this._waiters.get(key);
    if (!waiter) return false;

    this._waiters.delete(key);
    waiter.resolve(m);
    return true;
  }

  _createWaiter(chatId, userId, timeoutMs = 0) {
    if (chatId === undefined || chatId === null || chatId === '' ||
        userId === undefined || userId === null || userId === '') {
      throw new TypeError('chatId and userId are required');
    }

    const key = `${idString(chatId)}|${idString(userId)}`;
    if (this._waiters.has(key)) {
      throw new Error('already waiting for a message from this user');
    }

    let resolvePromise;
    let rejectPromise;
    let timer = null;
    let settled = false;
    const promise = new Promise((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (this._waiters.get(key) === waiter) this._waiters.delete(key);
      fn(value);
    };

    const waiter = {
      resolve: (msg) => finish(resolvePromise, msg),
      reject: (err) => finish(rejectPromise, err),
    };
    this._waiters.set(key, waiter);

    if (timeoutMs > 0) {
      timer = setTimeout(() => waiter.reject(new TimeoutError()), timeoutMs);
    }

    return { promise, cancel: (error) => waiter.reject(error) };
  }

  waitForMessage(chatId, userId, timeoutMs = 0) {
    try {
      return this._createWaiter(chatId, userId, timeoutMs).promise;
    } catch (error) {
      return Promise.reject(error);
    }
  }

  async ask(chatId, userId, prompt, timeoutMs = 0) {
    const pending = this._createWaiter(chatId, userId, timeoutMs);
    // Mark the promise handled if sending the prompt fails and we cancel the waiter.
    pending.promise.catch(() => {});
    try {
      await this.sendText(chatId, prompt);
    } catch (error) {
      pending.cancel(error);
      throw error;
    }
    const msg = await pending.promise;
    return message.content(msg);
  }

  async processUpdate(update) {
    if (this._tryWaiter(update)) return;
    await this._processUpdate(update);
  }

  async _safe(fn) {
    try {
      await fn();
    } catch (err) {
      if (this._onError) {
        try {
          await this._onError(null, err);
        } catch (handlerError) {
          this._log(`error handler failed: ${handlerError?.stack || handlerError}`);
          this._log(`original handler error: ${err?.stack || err}`);
        }
      } else {
        this._log(`handler error: ${err?.stack || err}`);
      }
    }
  }

  async _processUpdate(update) {
    for (const h of this._updateHandlers) await this._safe(() => h(update));

    const msg = update.message || update.edited_message;
    const isEdited = !update.message && !!update.edited_message;

    if (msg) {
      let handled = false;

      if (!isEdited) {
        const parsed = parseCommand(msg.text, this.username);
        const handler = parsed && this._commands.get(parsed.command);
        if (handler) {
          await this._safe(() => handler(msg));
          handled = true;
        }
      }

      if (!handled) {
        for (const item of this._messageHandlers) {
          if (isEdited ? !item.edited : !item.new) continue;
          await this._safe(() => item.handler(msg));
        }
      }
    }

    const cq = update.callback_query;
    if (cq) {
      for (const h of this._callbacks) await this._safe(() => h(cq));
    }

    await this._dispatch(update);

    if (cq) {
      const answered = this._answered.has(cq.id);
      if (this.autoAnswer && !answered) {
        await this.answerCallbackQuery(cq.id).catch(() => {});
      }
      this._answered.delete(cq.id);
    }
  }

  // ----- polling ------------------------------------------------------------

  async getMe() {
    return this.call('getMe');
  }

  async me() {
    if (this._me) return this._me;
    this._me = await this.getMe();
    this.username = this._me?.username || '';
    return this._me;
  }

  async getUpdates(offset = 0, limit = 100, timeout = 0, allowed, signal) {
    const params = { limit: limit > 0 ? limit : 100, timeout, allowed_updates: allowed };
    if (offset > 0) params.offset = offset;
    return this.call('getUpdates', params, { extraTimeout: timeout * 1000, signal });
  }

  get running() {
    return this._running;
  }

  async start(allowed) {
    const stop = () => this.stop();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
      await this.run({ allowed });
    } finally {
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
    }
  }

  async run({ pollTimeout = 30, dropPending = false, allowed } = {}) {
    if (this._running) throw new Error('bot is already running');
    this._running = true;

    const ac = new AbortController();
    this._abort = ac;
    const { signal } = ac;
    const pool = new Pool(this);

    try {
      try {
        await this.me();
      } catch (err) {
        if (err.code === 401) throw err;
        this._log(`getMe failed: ${err.message}`);
      }

      try {
        const info = await this.getWebhookInfo();
        if (info?.url) await this.deleteWebhook(dropPending);
      } catch {}

      if (dropPending) this._offset = 0;

      let failures = 0;

      while (!signal.aborted) {
        let updates;
        try {
          updates = await this.getUpdates(this._offset, 100, pollTimeout, allowed, signal);
        } catch (err) {
          if (signal.aborted) break;
          if (err.code === 401) throw err;
          this._log(`polling error: ${err.message}`);
          await sleep(backoff(failures++), signal);
          continue;
        }

        failures = 0;

        for (const update of updates) {
          if (update.update_id < this._offset) continue;
          const accepted = await pool.submit(update);
          if (!accepted) break;
          this._offset = update.update_id + 1;
        }
      }
    } finally {
      await pool.stop(this.shutdownTimeout);
      this._running = false;
      this._abort = null;
    }
  }

  stop() {
    this._abort?.abort();
  }

  // ----- webhook ------------------------------------------------------------

  async runWebhook({
    publicUrl,
    port = 8080,
    host = '0.0.0.0',
    path: hookPath = '',
    setHook = false,
    extra = {},
    secretToken = '',
    certFile = '',
    keyFile = '',
  } = {}) {
    if (this._running) throw new Error('bot is already running');
    this._running = true;

    const ac = new AbortController();
    this._abort = ac;

    const route = '/' + (hookPath || this.token.replaceAll(':', '_')).replace(/^\/+/, '');
    const fullUrl = String(publicUrl).replace(/\/+$/, '') + route;

    const pool = new Pool(this);

    try {
      await this.me().catch((err) => this._log(`getMe failed: ${err.message}`));

      const handler = (req, res) => {
        if (req.url === '/healthz') {
          res.writeHead(200).end('ok');
          return;
        }

        if (req.url !== route) {
          res.writeHead(404).end();
          return;
        }

        if (req.method !== 'POST') {
          res.writeHead(405).end('method not allowed');
          return;
        }

        if (secretToken) {
          const got = Buffer.from(String(req.headers['x-telegram-bot-api-secret-token'] ?? ''));
          const want = Buffer.from(secretToken);
          if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) {
            res.writeHead(403).end('forbidden');
            return;
          }
        }

        const chunks = [];
        let size = 0;
        let rejected = false;

        req.on('data', (chunk) => {
          size += chunk.length;
          if (size > 2 * 1024 * 1024) {
            rejected = true;
            res.writeHead(413).end();
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });

        req.on('end', () => {
          if (rejected) return;
          let update;
          try {
            update = parseJSON(Buffer.concat(chunks).toString('utf8'));
          } catch {
            res.writeHead(400).end('invalid update');
            return;
          }
          pool.submit(update).then((accepted) => {
            if (res.writableEnded) return;
            res.writeHead(accepted ? 200 : 503).end(accepted ? '' : 'shutting down');
          }).catch((error) => {
            this._log(`webhook queue error: ${error?.stack || error}`);
            if (!res.writableEnded) res.writeHead(500).end('processing error');
          });
        });
      };

      const server =
        certFile && keyFile
          ? https.createServer({ cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) }, handler)
          : http.createServer(handler);

      server.headersTimeout = 10000;
      server.requestTimeout = 30000;
      server.keepAliveTimeout = 120000;

      if (setHook) {
        const params = { url: fullUrl, ...extra };
        if (secretToken) params.secret_token = secretToken;
        await this.setWebhook(params);
      }

      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          resolve();
        });
      });

      await new Promise((resolve) => {
        if (ac.signal.aborted) return resolve();
        ac.signal.addEventListener('abort', resolve, { once: true });
      });

      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
        setTimeout(() => {
          server.closeAllConnections?.();
          resolve();
        }, this.shutdownTimeout).unref();
      });
    } finally {
      await pool.stop(this.shutdownTimeout);
      this._running = false;
      this._abort = null;
    }
  }

  async setWebhook(params, certificate) {
    const p = typeof params === 'string' ? { url: params } : params;
    return this.call('setWebhook', p, certificate ? { files: { certificate } } : {});
  }

  deleteWebhook(dropPending = false) {
    return this.call('deleteWebhook', { drop_pending_updates: dropPending });
  }

  getWebhookInfo() {
    return this.call('getWebhookInfo');
  }

  // ----- sending ------------------------------------------------------------

  sendMessage(chatId, text, ...opts) {
    return this.call('sendMessage', {
      ...optsToParams(mergeOpts(...opts), true),
      chat_id: chatId,
      text,
    });
  }

  sendText(chatId, text, ...opts) {
    return this.sendMessage(chatId, text, ...opts);
  }

  sendHTML(chatId, html, ...opts) {
    return this.sendMessage(chatId, html, optHTML(), ...opts);
  }

  sendMarkdown(chatId, md, ...opts) {
    return this.sendMessage(chatId, md, optMarkdown(), ...opts);
  }

  sendKeyboard(chatId, text, markup, ...opts) {
    return this.sendMessage(chatId, text, optKeyboard(markup), ...opts);
  }

  reply(msg, text, ...opts) {
    return this.sendMessage(msg.chat.id, text, ...opts, { replyToMessageId: msg.message_id });
  }

  replyText(msg, text, ...opts) {
    return this.reply(msg, text, ...opts);
  }

  async sendLong(chatId, text, ...opts) {
    const parts = splitText(text, MAX_MESSAGE_LENGTH);
    const base = mergeOpts(...opts);
    const sent = [];

    for (let i = 0; i < parts.length; i++) {
      const o = { ...base };
      if (i > 0) delete o.replyToMessageId;
      if (i < parts.length - 1) delete o.replyMarkup;
      sent.push(await this.sendMessage(chatId, parts[i], o));
    }

    return sent;
  }

  forwardMessage(chatId, fromChatId, messageId) {
    return this.call('forwardMessage', { chat_id: chatId, from_chat_id: fromChatId, message_id: messageId });
  }

  copyMessage(chatId, fromChatId, messageId, caption = '') {
    return this.call('copyMessage', {
      chat_id: chatId,
      from_chat_id: fromChatId,
      message_id: messageId,
      caption: caption || undefined,
    });
  }

  async _sendMedia(method, field, chatId, file, caption = '', extra = {}) {
    const params = { chat_id: chatId, caption: caption || undefined, ...extra };

    if (typeof file.source === 'string') {
      const remote =
        file.kind === 'remote' ||
        (file.kind !== 'path' && (/^https?:\/\//.test(file.source) || !fs.existsSync(file.source)));

      if (remote) {
        params[field] = file.source;
        return this.call(method, params);
      }
    }

    return this.call(method, params, { files: { [field]: file } });
  }

  sendPhoto(chatId, file, caption, extra) {
    return this._sendMedia('sendPhoto', 'photo', chatId, file, caption, extra);
  }

  sendAudio(chatId, file, caption, extra) {
    return this._sendMedia('sendAudio', 'audio', chatId, file, caption, extra);
  }

  sendDocument(chatId, file, caption, extra) {
    return this._sendMedia('sendDocument', 'document', chatId, file, caption, extra);
  }

  sendVideo(chatId, file, caption, extra) {
    return this._sendMedia('sendVideo', 'video', chatId, file, caption, extra);
  }

  sendAnimation(chatId, file, caption, extra) {
    return this._sendMedia('sendAnimation', 'animation', chatId, file, caption, extra);
  }

  sendVoice(chatId, file, caption, extra) {
    return this._sendMedia('sendVoice', 'voice', chatId, file, caption, extra);
  }

  sendVideoNote(chatId, file, extra) {
    return this._sendMedia('sendVideoNote', 'video_note', chatId, file, '', extra);
  }

  sendSticker(chatId, file, extra) {
    return this._sendMedia('sendSticker', 'sticker', chatId, file, '', extra);
  }

  sendFile(chatId, file, caption = '', extra = {}) {
    switch (detectMediaKind(file)) {
      case 'photo':
        return this.sendPhoto(chatId, file, caption, extra);
      case 'animation':
        return this.sendAnimation(chatId, file, caption, extra);
      case 'video':
        return this.sendVideo(chatId, file, caption, extra);
      case 'audio':
        return this.sendAudio(chatId, file, caption, extra);
      case 'voice':
        return this.sendVoice(chatId, file, caption, extra);
      default:
        return this.sendDocument(chatId, file, caption, extra);
    }
  }

  sendLocation(chatId, latitude, longitude, extra = {}) {
    return this.call('sendLocation', { chat_id: chatId, latitude, longitude, ...extra });
  }

  sendContact(chatId, phoneNumber, firstName, extra = {}) {
    return this.call('sendContact', { chat_id: chatId, phone_number: phoneNumber, first_name: firstName, ...extra });
  }

  sendMediaGroup(chatId, media) {
    if (!Array.isArray(media) || media.length < 2 || media.length > 10) {
      throw new Error('media group must contain between 2 and 10 items');
    }
    return this.call('sendMediaGroup', { chat_id: chatId, media });
  }

  sendChatAction(chatId, action) {
    return this.call('sendChatAction', { chat_id: chatId, action });
  }

  typing(chatId) {
    return this.sendChatAction(chatId, 'typing');
  }

  async withAction(chatId, action, fn) {
    const ac = new AbortController();

    const loop = (async () => {
      await this.sendChatAction(chatId, action).catch(() => {});
      while (!ac.signal.aborted) {
        await sleep(4000, ac.signal);
        if (ac.signal.aborted) break;
        await this.sendChatAction(chatId, action).catch(() => {});
      }
    })();

    try {
      return await fn();
    } finally {
      ac.abort();
      await loop;
    }
  }

  async broadcast(chatIds, text, ...opts) {
    const spacer = new Spacer(40);
    const results = [];

    for (const chatId of chatIds) {
      await spacer.wait();
      try {
        await this.sendText(chatId, text, ...opts);
        results.push({ chatId, error: null });
      } catch (error) {
        results.push({ chatId, error });
      }
    }

    return results;
  }

  // ----- editing and deleting -----------------------------------------------

  editMessageText(chatId, messageId, text, extra = {}) {
    return this.call('editMessageText', { chat_id: chatId, message_id: messageId, text, ...extra });
  }

  editMessageCaption(chatId, messageId, caption, extra = {}) {
    return this.call('editMessageCaption', { chat_id: chatId, message_id: messageId, caption, ...extra });
  }

  editMessageMedia(chatId, messageId, media, extra = {}) {
    return this.call('editMessageMedia', { chat_id: chatId, message_id: messageId, media, ...extra });
  }

  editMessageReplyMarkup(chatId, messageId, markup) {
    return this.call('editMessageReplyMarkup', { chat_id: chatId, message_id: messageId, reply_markup: markup });
  }

  async editText(chatId, messageId, text, ...opts) {
    try {
      const result = await this.editMessageText(chatId, messageId, text, optsToParams(mergeOpts(...opts), false));
      return result === true ? null : result;
    } catch (err) {
      if (isNotModified(err)) return null;
      throw err;
    }
  }

  async editKeyboard(chatId, messageId, markup) {
    try {
      await this.editMessageReplyMarkup(chatId, messageId, markup ?? { inline_keyboard: [] });
    } catch (err) {
      if (!isNotModified(err)) throw err;
    }
  }

  deleteMessage(chatId, messageId) {
    return this.call('deleteMessage', { chat_id: chatId, message_id: messageId });
  }

  async deleteMessages(chatId, ...ids) {
    let first = null;
    for (const id of ids) {
      try {
        await this.deleteMessage(chatId, id);
      } catch (err) {
        first ??= err;
      }
    }
    if (first) throw first;
  }

  // ----- callbacks ----------------------------------------------------------

  answerCallbackQuery(id, options = {}) {
    this._answered.add(id);
    return this.call('answerCallbackQuery', { callback_query_id: id, ...options });
  }

  answerCallback(id, text = '', alert = false) {
    const options = {};
    if (text) options.text = text;
    if (alert) options.show_alert = true;
    return this.answerCallbackQuery(id, options);
  }

  getFile(fileId) {
    return this.call('getFile', { file_id: fileId });
  }

  async downloadTo(fileId, writable) {
    const info = await this.getFile(fileId);
    if (!info?.file_path) throw new Error('file_path missing in getFile response');
    if (info.file_size > MAX_DOWNLOAD_SIZE) throw new Error('file exceeds 20 MB download limit');

    const url = `${this.baseUrl}/file/bot${this.token}/${info.file_path}`;
    const ac = new AbortController();
    const total = this.timeout > 0 ? this.timeout + Math.floor((info.file_size || 0) / (256 * 1024)) * 1000 : 0;
    const timer = total ? setTimeout(() => ac.abort(), total) : null;

    try {
      const res = await fetch(url, { signal: ac.signal });
      if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);

      let n = 0;
      for await (const chunk of Readable.fromWeb(res.body)) {
        n += chunk.length;
        if (n > MAX_DOWNLOAD_SIZE) throw new Error('download exceeds 20 MB limit');
        if (!writable.write(chunk)) await once(writable, 'drain');
      }
      return n;
    } catch (err) {
      throw new Error(this._redact(err.message));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async downloadToFile(fileId, destination) {
    const tmp = path.join(path.dirname(destination), `.download-${crypto.randomBytes(6).toString('hex')}`);
    const out = fs.createWriteStream(tmp);

    try {
      await this.downloadTo(fileId, out);
      out.end();
      await once(out, 'finish');
      await fs.promises.rename(tmp, destination);
    } catch (err) {
      out.destroy();
      await fs.promises.rm(tmp, { force: true });
      throw err;
    }
  }

  async downloadFile(fileId, destination = '') {
    const chunks = [];
    await this.downloadTo(fileId, { write: (c) => (chunks.push(Buffer.from(c)), true) });
    const data = Buffer.concat(chunks);
    if (destination) await fs.promises.writeFile(destination, data);
    return data;
  }

  // ----- misc api -----------------------------------------------------------

  logOut() {
    return this.call('logOut');
  }

  close() {
    return this.call('close');
  }

  setMyCommands(commands, extra = {}) {
    return this.call('setMyCommands', { commands, ...extra });
  }

  setCommands(...commands) {
    return this.setMyCommands(commands);
  }

  deleteMyCommands(extra = {}) {
    return this.call('deleteMyCommands', extra);
  }

  getMyCommands(extra = {}) {
    return this.call('getMyCommands', extra);
  }

  getChat(chatId) {
    return this.call('getChat', { chat_id: chatId });
  }

  pinChatMessage(chatId, messageId) {
    return this.call('pinChatMessage', { chat_id: chatId, message_id: messageId });
  }

  unpinChatMessage(chatId, messageId) {
    return this.call('unpinChatMessage', { chat_id: chatId, message_id: messageId });
  }

  getUserProfilePhotos(userId, offset = 0, limit = 100) {
    return this.call('getUserProfilePhotos', { user_id: userId, offset, limit });
  }

  getStickerSet(name) {
    return this.call('getStickerSet', { name });
  }
}

function isTransientError(err) {
  const code = err?.cause?.code || err?.code || '';
  if (['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN', 'EPIPE', 'ENOTFOUND'].includes(code)) return true;
  if (String(code).startsWith('UND_ERR')) return true;
  return /fetch failed|socket|terminated/i.test(err?.message || '');
}

export const createBot = (token, options) => new Bot(token, options);

export default Bot;
