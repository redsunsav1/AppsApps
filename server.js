import express from 'express';
import compression from 'compression';
import pg from 'pg';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import xml2js from 'xml2js';
import cron from 'node-cron';
import multer from 'multer';
import nodemailer from 'nodemailer';
import { importSiteNews } from './server/newsImport.js';
import { renderPrivacyPolicy, missingPolicyVars } from './server/privacyPolicy.js';
import { renderMarketingConsent, renderPrizeRules, renderClubTerms } from './server/legalPages.js';
import { ensureGoldSchema, addGold, voidGoldEntry, goldSummary, goldHistory, GOLD_HOLD_DAYS } from './server/gold.js';
import { verifyDealInAmo } from './server/dealVerification.js';
import { createPollingStatus, startTelegramPolling, startMaxPolling } from './server/botPolling.js';
import { formatBookingConflictAlert, CONFLICT_IGNORED_STAGES } from './server/bookingConflict.js';
import { isLeadOnBookingEnabled, isCloseReleasedEnabled, AMO_STATUS_CLOSED_LOST, buildLeadContacts, buildLeadName, preliminaryLeadNote, releasedLeadNote } from './server/amoBookingLead.js';
import { initSalesOffice, registerSalesOffice } from './server/salesOffice.js';
import { initSalesAccess, registerSalesAccess } from './server/salesAccess.js';
import { salesAmoConfig, syncSalesAmo } from './server/salesAmo.js';
import { createProfitbaseClient } from './server/profitbase.js';
import { ensurePrizeSchema, seedPrizeCatalog, publicProduct } from './server/prizes.js';
import { auditUsers } from './server/userAudit.js';

// =============================================
// MAX Messenger Platform Adapter (inline)
// =============================================
// Встроен напрямую в server.js — без отдельного файла-модуля.
// Активируется через env: MAX_ENABLED=true + MAX_BOT_TOKEN=<token>

const MAX_API_BASE = process.env.MAX_API_BASE || 'https://platform-api.max.ru';

function isMaxEnabled() {
  return process.env.MAX_ENABLED === 'true';
}

function _maxGetToken() {
  return process.env.MAX_BOT_TOKEN || '';
}

function _maxValidateInitData(initData) {
  const token = _maxGetToken();
  if (!token || !initData) return null;
  try {
    const urlParams = new URLSearchParams(initData);
    const hash = urlParams.get('hash') || urlParams.get('sign') || urlParams.get('signature');
    if (!hash) return null;
    urlParams.delete('hash'); urlParams.delete('sign'); urlParams.delete('signature');
    const pairs = [];
    for (const [k, v] of urlParams.entries()) pairs.push(`${k}=${v}`);
    pairs.sort();
    const dataCheckString = pairs.join('\n');
    const secretKey1 = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
    const checkHash1 = crypto.createHmac('sha256', secretKey1).update(dataCheckString).digest('hex');
    const checkHash2 = crypto.createHmac('sha256', token).update(dataCheckString).digest('hex');
    const fail = (reason) => {
      lastMaxAuthFailure = { at: new Date().toISOString(), reason, fields: pairs.map(p => p.split('=')[0]) };
      return null;
    };
    if (!safeEqual(checkHash1, hash) && !safeEqual(checkHash2, hash)) return fail('подпись не совпала');
    // Формат MAX менялся; если auth_date нет, не запираем всех пользователей MAX.
    if (!initDataAgeOk(urlParams, { required: false })) return fail('initData старше суток');
    const userStr = urlParams.get('user');
    if (userStr) {
      try {
        const u = JSON.parse(userStr);
        return { id: Number(u.id || u.user_id), first_name: u.first_name || u.name || '', last_name: u.last_name || '', username: u.username || '' };
      } catch {}
    }
    const userId = urlParams.get('user_id') || urlParams.get('id');
    if (userId) return { id: Number(userId), first_name: urlParams.get('first_name') || '', last_name: urlParams.get('last_name') || '', username: urlParams.get('username') || '' };
    return null;
  } catch (e) {
    console.error('[MAX] HMAC validation error:', e.message);
    return null;
  }
}

// Почему последний вход через MAX не прошёл проверку подписи — для диагностики бота.
// Только имена полей и причина, без значений.
let lastMaxAuthFailure = null;

function parseMaxInitData(initData) {
  if (!initData) return null;
  // Без проверки подписи кто угодно входит под любым аккаунтом MAX, поэтому
  // режим отладки работает только в разработке, даже если переменная задана.
  if (process.env.MAX_TRUST_INIT_DATA === 'true' && process.env.NODE_ENV === 'development') {
    console.warn('[MAX] ⚠️ MAX_TRUST_INIT_DATA=true — валидация отключена (dev-режим)');
    try {
      const urlParams = new URLSearchParams(initData);
      const userStr = urlParams.get('user');
      if (userStr) { const u = JSON.parse(userStr); return { id: Number(u.id || u.user_id), first_name: u.first_name || u.name || '', last_name: u.last_name || '', username: u.username || '' }; }
      const userId = urlParams.get('user_id') || urlParams.get('id');
      if (userId) return { id: Number(userId), first_name: urlParams.get('first_name') || '', last_name: '', username: '' };
    } catch {}
    return null;
  }
  return _maxValidateInitData(initData);
}

async function _maxApiCall(method, path2, body) {
  const token = _maxGetToken();
  if (!token) return { ok: false, error: 'MAX_BOT_TOKEN не задан' };
  try {
    const resp = await fetch(`${MAX_API_BASE}${path2}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'Authorization': token },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await resp.text();
    let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
    if (!resp.ok) { console.error(`[MAX API] ${method} ${path2} → HTTP ${resp.status}:`, data); return { ok: false, status: resp.status, error: data.message || data.error || text, data }; }
    return { ok: true, data };
  } catch (e) {
    console.error(`[MAX API] ${method} ${path2} → exception:`, e.message);
    return { ok: false, error: e.message };
  }
}

async function sendMaxMessage(recipientId, text, attachments) {
  if (!isMaxEnabled()) return { ok: false, error: 'MAX не активен' };
  if (!recipientId) return { ok: false, error: 'recipientId пустой' };
  const body = { text };
  if (/<\/?[a-z][\s\S]*>/i.test(String(text))) body.format = 'html';
  if (attachments && attachments.length) body.attachments = attachments;
  console.log(`[MAX] 📤 → user ${recipientId}: ${String(text).slice(0, 80)}`);
  const result = await _maxApiCall('POST', `/messages?user_id=${encodeURIComponent(String(recipientId))}`, body);
  if (result.ok) console.log(`[MAX] ✅ delivered to ${recipientId}`);
  return result;
}

async function notifyAdminMax(text, inlineKeyboard) {
  const adminId = process.env.ADMIN_MAX_ID;
  if (!adminId) { console.warn('[MAX] ADMIN_MAX_ID не задан'); return { ok: false, error: 'no ADMIN_MAX_ID' }; }
  return sendMaxMessage(adminId, text, buildMaxInlineKeyboard(inlineKeyboard));
}

async function registerMaxWebhook() {
  if (!isMaxEnabled()) return;
  const baseUrl = process.env.MAX_WEBHOOK_URL || process.env.WEBHOOK_URL;
  if (!baseUrl) { console.warn('[MAX] WEBHOOK_URL не задан — webhook не зарегистрирован'); return; }
  const fullUrl = `${baseUrl.replace(/\/$/, '')}/api/max-webhook`;
  const body = {
    url: fullUrl,
    update_types: ['bot_started', 'message_created', 'message_callback'],
  };
  if (process.env.MAX_WEBHOOK_SECRET) body.secret = process.env.MAX_WEBHOOK_SECRET;
  const result = await _maxApiCall('POST', '/subscriptions', body);
  console.log('[MAX] 🔗 webhook:', result.ok ? `registered → ${fullUrl}` : result.error);
  return result;
}

function getMaxMiniAppLink() {
  const botName = process.env.MAX_BOT_USERNAME || process.env.MAX_BOT_NAME || 'id301904538307_bot';
  return `https://max.ru/${botName}?startapp`;
}

function getAppUrl() {
  return process.env.APP_URL || process.env.WEBAPP_URL || process.env.WEBHOOK_URL || 'https://partnerbuild.ru';
}

// Имя Telegram-бота нужно для пригласительной ссылки. Берём его через getMe,
// чтобы не заводить ещё одну переменную окружения и не рассинхронизировать её
// с реальным ботом. Результат кэшируем — он не меняется.
let cachedTelegramBotUsername = null;
async function getTelegramBotUsername() {
  if (cachedTelegramBotUsername) return cachedTelegramBotUsername;
  if (process.env.TELEGRAM_BOT_USERNAME) {
    cachedTelegramBotUsername = process.env.TELEGRAM_BOT_USERNAME.replace('@', '');
    return cachedTelegramBotUsername;
  }
  const token = process.env.BOT_TOKEN;
  if (!token) return null;
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/getMe`, { signal: AbortSignal.timeout(5000) });
    const data = await r.json();
    if (data?.ok && data.result?.username) {
      cachedTelegramBotUsername = data.result.username;
      return cachedTelegramBotUsername;
    }
    console.warn('[invite] getMe без username:', JSON.stringify(data).slice(0, 200));
  } catch (e) {
    console.warn('[invite] getMe не ответил:', e.message);
  }
  return null;
}

function getAppOpenKeyboard() {
  return [[{ text: 'Открыть приложение', url: getAppUrl() }]];
}

function buildMaxStartKeyboard() {
  return [{
    type: 'inline_keyboard',
    payload: {
      buttons: [[
        { type: 'open_app', text: 'Открыть приложение', web_app: getMaxMiniAppLink() },
      ], [
        { type: 'link', text: 'Открыть по ссылке', url: getMaxMiniAppLink() },
      ]],
    },
  }];
}

function buildMaxInlineKeyboard(inlineKeyboard) {
  if (!inlineKeyboard || !Array.isArray(inlineKeyboard)) return undefined;
  const buttons = inlineKeyboard
    .map(row => (Array.isArray(row) ? row : []).map(button => {
      if (button.callback_data) {
        return { type: 'callback', text: button.text, payload: button.callback_data };
      }
      if (button.url) {
        return { type: 'link', text: button.text, url: button.url };
      }
      if (button.web_app) {
        return { type: 'open_app', text: button.text, web_app: button.web_app.url || button.web_app };
      }
      return null;
    }).filter(Boolean))
    .filter(row => row.length > 0);
  if (!buttons.length) return undefined;
  return [{ type: 'inline_keyboard', payload: { buttons } }];
}

function getMaxUpdateUserId(update) {
  return update?.user?.user_id
    || update?.user?.id
    || update?.message?.sender?.user_id
    || update?.message?.sender?.id
    || update?.message?.from?.user_id
    || update?.message?.from?.id
    || update?.chat_id;
}

function getMaxUpdateText(update) {
  return String(update?.message?.body?.text || update?.message?.text || update?.text || '').trim();
}

function getMaxCallbackPayload(update) {
  return update?.callback?.payload
    || update?.callback?.button?.payload
    || update?.callback?.data
    || update?.message?.callback?.payload
    || update?.message?.body?.payload
    || update?.payload
    || '';
}

function getMaxCallbackId(update) {
  return update?.callback?.callback_id
    || update?.callback_id
    || update?.message?.callback?.callback_id
    || '';
}

function getMaxMessageText(update) {
  return String(update?.message?.body?.text || update?.message?.text || '').trim();
}

async function answerMaxCallback(callbackId, notification, messageText) {
  if (!callbackId) return { ok: false, error: 'no callback_id' };
  const body = { notification };
  if (messageText) {
    body.message = { text: messageText, format: 'html', attachments: [] };
  }
  return _maxApiCall('POST', `/answers?callback_id=${encodeURIComponent(String(callbackId))}`, body);
}

console.log(isMaxEnabled() ? '🟣 MAX platform ENABLED' : '⚪ MAX platform disabled (set MAX_ENABLED=true to enable)');

// Поддержка обоих имён переменной (TELEGRAM_BOT_TOKEN в Amvera, BOT_TOKEN в коде)
if (!process.env.BOT_TOKEN && process.env.TELEGRAM_BOT_TOKEN) {
  process.env.BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const { Pool } = pg;

// Аварийные выключатели. Загрузка документов уже защищена согласием самого покупателя,
// а рассылки уходят только тем, кто отдельно согласился на рекламу, поэтому по умолчанию
// оба включены: выкатка не должна молча останавливать брони. Выключаются значением 'false'.
const DOCUMENT_UPLOAD_ENABLED = process.env.ENABLE_DOCUMENT_UPLOAD !== 'false';
const MARKETING_BROADCASTS_ENABLED = process.env.ENABLE_MARKETING_BROADCASTS !== 'false';
const PD_CONSENT_VERSION = process.env.PD_CONSENT_VERSION || '2026-10-28';
const MARKETING_CONSENT_VERSION = process.env.MARKETING_CONSENT_VERSION || '2026-10-28';
const LEADERBOARD_CONSENT_VERSION = process.env.LEADERBOARD_CONSENT_VERSION || '2026-10-28';

// Доверяем reverse proxy Amvera — req.ip берётся из X-Forwarded-For,
// иначе все клиенты за прокси выглядят как один IP и попадают в общий rate-limit
app.set('trust proxy', true);
app.disable('x-powered-by');

// Принимаем только то, что реально бывает в документах сделки: фото, PDF, Word.
// Всё остальное (архивы, экзешники, скрипты) отсекается до попадания в память.
const ALLOWED_UPLOAD_MIME = /^(image\/|application\/pdf$|application\/msword$|application\/vnd\.openxmlformats-officedocument\.)/;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter(req, file, cb) {
    if (ALLOWED_UPLOAD_MIME.test(file.mimetype || '')) return cb(null, true);
    cb(new Error('Недопустимый тип файла. Разрешены: фото, PDF, Word.'));
  },
});

function requireDocumentUploadEnabled(req, res, next) {
  if (!DOCUMENT_UPLOAD_ENABLED) {
    return res.status(503).json({
      error: 'Загрузка документов временно отключена до настройки прямого согласия покупателя и защищённого хранения',
    });
  }
  next();
}

// CORS: по умолчанию разрешаем только собственные домены приложения и локальную разработку.
const DEFAULT_ALLOWED_ORIGINS = [
  'https://partnerbuild.ru',
  'https://web.telegram.org',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
];
for (const envUrl of [process.env.APP_URL, process.env.WEBAPP_URL, process.env.WEBHOOK_URL, process.env.MAX_WEBHOOK_URL]) {
  if (envUrl) DEFAULT_ALLOWED_ORIGINS.push(envUrl.replace(/\/$/, ''));
}
const ALLOWED_ORIGINS = [
  ...DEFAULT_ALLOWED_ORIGINS,
  ...(process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean),
];
const allowedOriginsSet = new Set(ALLOWED_ORIGINS);

// Базовые security-заголовки. X-Frame-Options не ставим: приложение живёт
// внутри iframe Telegram/MAX — вместо него точечный frame-ancestors в CSP.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'self' https://web.telegram.org https://*.telegram.org https://max.ru https://*.max.ru");
  next();
});

app.use((req, res, next) => {
  const origin = req.get('Origin');
  if (origin && allowedOriginsSet.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,X-Init-Data,X-Admin-Pin');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  return next();
});

app.use(compression({ level: 6 }));
app.use(express.json({ limit: '5mb' }));

function readCookie(req, name) {
  const raw = String(req.get('cookie') || '');
  for (const part of raw.split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) {
      try { return decodeURIComponent(value.join('=')); } catch { return ''; }
    }
  }
  return '';
}

function setPwaSessionCookie(res, token) {
  if (!token) return;
  res.cookie('kp_session', token, {
    httpOnly: true,
    secure: process.env.NODE_ENV !== 'development',
    sameSite: 'strict',
    path: '/',
    maxAge: 30 * 24 * 60 * 60 * 1000,
  });
}

// Existing handlers read initData from body/header. For PWA sessions the bearer
// token is kept in an HttpOnly cookie, so it is injected server-side only.
app.use((req, res, next) => {
  const session = readCookie(req, 'kp_session');
  if (session) {
    if (req.body && typeof req.body === 'object' && !req.body.initData) req.body.initData = session;
    if (!req.pwaSessionToken) req.pwaSessionToken = session;
  }
  next();
});
app.get(['/sales-office', '/sales-office.html'], (_req, res) => {
  res.set('Content-Security-Policy', "frame-ancestors 'none'");
  res.set('X-Frame-Options', 'DENY');
  res.set('Cache-Control', 'no-store');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.sendFile(path.join(__dirname, 'dist', 'sales-office.html'));
});

// Статика: кэш 7 дней для ассетов, 0 для index.html (всегда свежий)
app.use(express.static(path.join(__dirname, 'dist'), {
  maxAge: '7d',
  setHeaders(res, filePath) {
    if (filePath.endsWith('index.html') || filePath.endsWith('sw.js')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    }
  },
}));

// Rate limiting (in-memory)
const rlMap = new Map();
function rateLimit(windowMs, maxReq) {
  return (req, res, next) => {
    const key = (req.ip || '0') + req.path;
    const now = Date.now();
    let e = rlMap.get(key);
    if (!e || now - e.s > windowMs) { e = { s: now, c: 0 }; rlMap.set(key, e); }
    e.c++;
    if (e.c > maxReq) return res.status(429).json({ error: 'Слишком много запросов' });
    next();
  };
}
setInterval(() => { const now = Date.now(); for (const [k, v] of rlMap) { if (now - v.s > 900000) rlMap.delete(k); } }, 900000);

// Rate limit по пользователю, а не по IP: в Telegram WebApp множество клиентов
// приходит с одних и тех же адресов, и IP-лимит либо бесполезен (слишком щедрый),
// либо бьёт по невиновным. Ключ — хэш initData/токена; без него откат на IP.
// IP покупателя в аудите держим только в виде HMAC: доказательство согласия
// сохраняется, а сам адрес не лежит открытым текстом.
function hashConsentValue(value) {
  if (!value) return null;
  const secret = process.env.CONSENT_AUDIT_SECRET || process.env.ADMIN_SECRET || process.env.BOT_TOKEN;
  if (!secret) return null;
  return crypto.createHmac('sha256', secret).update(String(value)).digest('hex');
}

function rateLimitByUser(windowMs, maxReq) {
  return (req, res, next) => {
    const initData = req.body?.initData || req.get('x-init-data') || '';
    const who = initData
      ? crypto.createHash('sha256').update(String(initData)).digest('hex').slice(0, 16)
      : (req.ip || '0');
    const key = 'u:' + who + req.path;
    const now = Date.now();
    let e = rlMap.get(key);
    if (!e || now - e.s > windowMs) { e = { s: now, c: 0 }; rlMap.set(key, e); }
    e.c++;
    if (e.c > maxReq) return res.status(429).json({ error: 'Слишком много запросов. Попробуйте позже.' });
    next();
  };
}

// Лимит на вход: считаем по учётным данным (initData / PWA-токен), а не по IP.
// Целое агентство может сидеть за одним Wi-Fi (50+ человек на одном адресе),
// и IP-лимит 30 входов за 15 минут запирал бы весь офис. IP-потолок оставлен
// щедрым — только против явного мусорного трафика.
function rateLimitAuth(windowMs, perUser, perIp) {
  return (req, res, next) => {
    const now = Date.now();
    const over = (key, max) => {
      let e = rlMap.get(key);
      if (!e || now - e.s > windowMs) { e = { s: now, c: 0 }; rlMap.set(key, e); }
      e.c++;
      return e.c > max;
    };
    const cred = req.body?.initData || req.body?.token || req.get('x-init-data') || req.pwaSessionToken || '';
    const tooMany = over('ip:' + (req.ip || '0') + req.path, perIp)
      || (cred && over('a:' + crypto.createHash('sha256').update(String(cred)).digest('hex').slice(0, 16) + req.path, perUser));
    if (tooMany) return res.status(429).json({ error: 'Слишком много запросов. Попробуйте позже.' });
    next();
  };
}

function hashComplianceValue(value) {
  if (!value) return null;
  const secret = process.env.CONSENT_AUDIT_SECRET || process.env.ADMIN_SECRET || process.env.BOT_TOKEN;
  if (!secret) return null;
  return crypto.createHmac('sha256', secret).update(String(value)).digest('hex');
}

// PostgreSQL Pool
const PG_POOL_MAX = Math.max(2, parseInt(process.env.PG_POOL_MAX || '15', 10) || 15);
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: PG_POOL_MAX,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
});
pool.on('error', (err) => console.error('⚠️ Pool error:', err.message));

const BOOKING_HOLD_HOURS = Math.max(1, parseInt(process.env.BOOKING_HOLD_HOURS || '72', 10) || 72);
// Бронь только с паспортом: риелтор отправляет покупателю ссылку, квартира закрепляется
// в момент загрузки паспорта и сразу уходит застройщику. Так бронь у нас и у застройщика
// означает одно и то же. BOOKING_REQUIRES_PASSPORT=false возвращает старую бронь в два шага.
const BOOKING_REQUIRES_PASSPORT = process.env.BOOKING_REQUIRES_PASSPORT !== 'false';
const BOOKING_EXPIRY_CRON = process.env.BOOKING_EXPIRY_CRON || '*/15 * * * *';
// Таймаут загрузки XML-фида застройщика
const FEED_FETCH_TIMEOUT_MS = Math.max(1000, parseInt(process.env.FEED_FETCH_TIMEOUT_MS || '8000', 10) || 8000);
// Максимальный возраст подписанного контакта из requestContact (защита от повтора)
const CONTACT_MAX_AGE_SECONDS = Math.max(60, parseInt(process.env.CONTACT_MAX_AGE_SECONDS || '900', 10) || 900);

// Подпись initData бессрочна, поэтому возраст ограничиваем сами: перехваченная
// строка (из логов, заголовка, консоли) перестаёт работать через сутки. Мессенджер
// выдаёт свежую initData при каждом открытии приложения, живых людей это не задевает.
const INIT_DATA_MAX_AGE_SECONDS = Math.max(300, parseInt(process.env.INIT_DATA_MAX_AGE_SECONDS || '86400', 10) || 86400);

function initDataAgeOk(urlParams, { required }) {
  const authDate = Number(urlParams.get('auth_date'));
  if (!authDate) return !required;
  return (Date.now() / 1000 - authDate) <= INIT_DATA_MAX_AGE_SECONDS;
}

// Сравнение секретов и подписей за постоянное время: обычное !== выдаёт по таймингу,
// сколько первых символов совпало. Хэшируем, чтобы не утекала и длина.
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a ?? '')).digest();
  const hb = crypto.createHash('sha256').update(String(b ?? '')).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// PWA-токен живёт, пока им пользуются: после PWA_TOKEN_IDLE_DAYS дней тишины он
// перестаёт работать. Вход через мессенджер продлевает его или выпускает новый.
// Токен не хэшируем: тот же токен отдаётся при входе с каждого устройства
// (Telegram, MAX, браузер), и хэш сделал бы это невозможным без выхода везде.
const PWA_TOKEN_IDLE_DAYS = Math.max(7, parseInt(process.env.PWA_TOKEN_IDLE_DAYS || '90', 10) || 90);

function isPwaTokenIdle(user) {
  if (!user?.pwa_token_used_at) return false;
  return Date.now() - new Date(user.pwa_token_used_at).getTime() > PWA_TOKEN_IDLE_DAYS * 86400000;
}

// Отметку пишем не чаще раза в сутки, чтобы каждый запрос не превращался в UPDATE.
function touchPwaToken(user) {
  const last = user?.pwa_token_used_at ? new Date(user.pwa_token_used_at).getTime() : 0;
  if (Date.now() - last < 86400000) return;
  pool.query('UPDATE users SET pwa_token_used_at = NOW() WHERE id = $1', [user.id])
    .catch(e => console.warn('[pwa] touch:', e.message));
}

async function ensurePwaToken(user) {
  if (user.pwa_token && !isPwaTokenIdle(user)) {
    touchPwaToken(user);
    return user.pwa_token;
  }
  const token = crypto.randomBytes(32).toString('hex');
  await pool.query('UPDATE users SET pwa_token = $1, pwa_token_used_at = NOW() WHERE id = $2', [token, user.id]);
  return token;
}

// Transaction helper
async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// =============================================
// HMAC-валидация Telegram initData
// =============================================
function validateTelegramData(initData) {
  const BOT_TOKEN = process.env.BOT_TOKEN;
  if (!BOT_TOKEN || !initData) return null;
  try {
    const urlParams = new URLSearchParams(initData);
    const hash = urlParams.get('hash');
    if (!hash) return null;
    urlParams.delete('hash');
    const dataCheckArr = [];
    for (const [key, value] of urlParams.entries()) {
      dataCheckArr.push(`${key}=${value}`);
    }
    dataCheckArr.sort();
    const dataCheckString = dataCheckArr.join('\n');
    const secretKey = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    const checkHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
    if (!safeEqual(checkHash, hash)) return null;
    if (!initDataAgeOk(urlParams, { required: true })) return null;
    const userStr = urlParams.get('user');
    if (!userStr) return null;
    return JSON.parse(userStr);
  } catch (e) {
    console.error('HMAC validation error:', e.message);
    return null;
  }
}

// Проверка контакта, полученного через WebApp.requestContact().
// Telegram отдаёт query-string той же структуры, что и initData (contact, auth_date, hash),
// подписанную тем же секретом. Возвращает объект контакта или null.
function validateTelegramContact(contactResponse) {
  const BOT_TOKEN = process.env.BOT_TOKEN;
  if (!BOT_TOKEN || !contactResponse) return null;
  try {
    const urlParams = new URLSearchParams(contactResponse);
    const hash = urlParams.get('hash');
    if (!hash) return null;
    urlParams.delete('hash');
    const dataCheckArr = [];
    for (const [key, value] of urlParams.entries()) {
      dataCheckArr.push(`${key}=${value}`);
    }
    dataCheckArr.sort();
    const dataCheckString = dataCheckArr.join('\n');
    const secretKey = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    const checkHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
    if (!safeEqual(checkHash, hash)) return null;

    // Подпись не имеет срока годности сама по себе — ограничиваем возраст вручную,
    // чтобы старый перехваченный ответ нельзя было переиспользовать.
    const authDate = Number(urlParams.get('auth_date'));
    if (!authDate || (Date.now() / 1000 - authDate) > CONTACT_MAX_AGE_SECONDS) return null;

    const contactStr = urlParams.get('contact');
    if (!contactStr) return null;
    const contact = JSON.parse(contactStr);
    if (!contact || !contact.phone_number || !contact.user_id) return null;
    return contact;
  } catch (e) {
    console.error('Contact validation error:', e.message);
    return null;
  }
}

function parseTelegramUser(initData) {
  if (process.env.BOT_TOKEN) return validateTelegramData(initData);
  console.warn('⚠️ BOT_TOKEN не задан! Валидация initData отключена (dev-режим)');
  try {
    const urlParams = new URLSearchParams(initData);
    return JSON.parse(urlParams.get('user'));
  } catch (e) { return null; }
}

// Универсальная авторизация: Telegram initData ИЛИ MAX initData ИЛИ PWA-токен
// ВАЖНО: Telegram-путь не изменён, MAX и PWA — fallback после него.
// Возвращает: { id, username, first_name, _platform: 'telegram'|'max'|'pwa' }
async function resolveAuth(initDataOrToken, platformHint) {
  if (!initDataOrToken) return null;

  // 1. Telegram initData (как раньше — приоритет, ничего не сломалось)
  if (platformHint !== 'max') {
    const tgUser = parseTelegramUser(initDataOrToken);
    if (tgUser) return { ...tgUser, _platform: 'telegram' };
  }

  // 2. MAX initData (только если платформа активирована)
  if (isMaxEnabled() && platformHint !== 'telegram') {
    const maxUser = parseMaxInitData(initDataOrToken);
    if (maxUser) {
      // Для MAX-юзера ищем/создаём запись в users по max_id
      try {
        const res = await pool.query('SELECT * FROM users WHERE max_id = $1', [maxUser.id]);
        if (res.rows.length > 0) {
          const u = res.rows[0];
          return {
            id: u.max_id,
            username: u.username,
            first_name: u.first_name,
            _platform: 'max',
            _dbId: u.id,
          };
        }
      } catch (e) {
        console.error('resolveAuth max lookup error:', e.message);
      }
      // Юзер прошёл подпись, но в БД его ещё нет — возвращаем как нового
      return { ...maxUser, _platform: 'max', _isNew: true };
    }
  }

  // 3. PWA-токен (как раньше)
  try {
    const res = await pool.query('SELECT * FROM users WHERE pwa_token = $1', [initDataOrToken]);
    if (res.rows.length > 0 && !isPwaTokenIdle(res.rows[0])) {
      const user = res.rows[0];
      touchPwaToken(user);
      return {
        id: user.telegram_id || user.max_id,
        username: user.username,
        first_name: user.first_name,
        _platform: user.platform || (user.telegram_id ? 'telegram' : 'max'),
        _dbId: user.id,
      };
    }
  } catch (e) {
    console.error('resolveAuth pwa_token error:', e.message);
  }
  return null;
}

// Привязать внешний ID мессенджера к аккаунту.
// Конфликт по (provider, provider_user_id) означает, что ID уже числится за другим
// аккаунтом — переводим его на нового владельца (так работает слияние).
// Второй уникальный индекс (user_id, provider) не даст аккаунту получить два ID
// одного мессенджера: транзакция упадёт, и это правильное поведение.
async function attachIdentity(executor, userId, provider, providerUserId) {
  if (!userId || !provider || !providerUserId) return;
  await executor.query(`
    INSERT INTO user_identities (user_id, provider, provider_user_id)
    VALUES ($1, $2, $3)
    ON CONFLICT (provider, provider_user_id)
    DO UPDATE SET user_id = EXCLUDED.user_id
  `, [userId, provider, String(providerUserId)]);
}

// Поиск аккаунта по внешнему ID: сначала таблица идентичностей, затем legacy-колонка.
// Ошибка обращения к user_identities (например, миграция не дошла до создания
// таблицы) НЕ должна закрывать вход: авторизация обязана работать по старым
// колонкам, как работала до появления идентичностей.
async function queryIdentity(provider, providerUserId) {
  try {
    const res = await pool.query(`
      SELECT u.* FROM user_identities i
      JOIN users u ON u.id = i.user_id
      WHERE i.provider = $1 AND i.provider_user_id = $2
    `, [provider, String(providerUserId)]);
    return res.rows[0] || null;
  } catch (e) {
    console.error('[identities] таблица недоступна, вход по legacy-колонкам:', e.message);
    return null;
  }
}

async function findUserByIdentity(provider, providerUserId) {
  const viaIdentity = await queryIdentity(provider, providerUserId);
  if (viaIdentity) return viaIdentity;

  const legacy = provider === 'max'
    ? await pool.query('SELECT * FROM users WHERE max_id = $1', [providerUserId])
    : await pool.query('SELECT * FROM users WHERE telegram_id = $1', [providerUserId]);
  return legacy.rows[0] || null;
}

// Универсальный резолвер: всегда возвращает полную строку из таблицы users + _platform.
// Работает для Telegram initData, MAX initData, MAX URL-hash и PWA-токена.
async function resolveDbUser(initData, platformHint) {
  const auth = await resolveAuth(initData, platformHint);
  if (!auth) return null;
  try {
    let r;
    if (auth._dbId) {
      r = await pool.query('SELECT * FROM users WHERE id = $1', [auth._dbId]);
    } else {
      // Сначала спрашиваем таблицу идентичностей — она единственная знает про все
      // способы входа. Legacy-колонки остаются запасным путём: если бэкфилл почему-то
      // не дошёл до этой строки, пользователь всё равно войдёт.
      const provider = auth._platform === 'max' ? 'max' : 'telegram';
      const viaIdentity = await queryIdentity(provider, auth.id);
      if (viaIdentity) {
        r = { rows: [viaIdentity] };
      } else {
        r = provider === 'max'
          ? await pool.query('SELECT * FROM users WHERE max_id = $1', [auth.id])
          : await pool.query('SELECT * FROM users WHERE telegram_id = $1', [auth.id]);
        // Нашли по старой колонке — значит записи в user_identities не хватает, чиним на лету.
        if (r.rows.length > 0) {
          await attachIdentity(pool, r.rows[0].id, provider, auth.id).catch(e =>
            console.warn('[identities] дозапись не удалась:', e.message));
        }
      }
    }
    return r.rows.length > 0 ? { ...r.rows[0], _platform: auth._platform } : null;
  } catch (e) {
    console.error('resolveDbUser error:', e.message);
    return null;
  }
}

async function isAdmin(initData) {
  if (!initData) return false;
  try {
    const user = await resolveDbUser(initData);
    return !!user?.is_admin;
  } catch (e) { return false; }
}

async function canManageBookings(initData) {
  if (!initData) return false;
  try {
    const user = await resolveDbUser(initData);
    return !!(user?.is_admin || user?.can_manage_bookings);
  } catch (e) { return false; }
}

// Шахматка, проекты и рейтинг — только подтверждённым партнёрам и сотрудникам.
// Админ и менеджер отдела продаж могли не проходить регистрацию партнёра.
function isStaff(user) {
  return !!(user?.is_admin || user?.can_manage_bookings);
}

async function requireRegisteredRequest(req, res, next) {
  try {
    const initData = req.get('x-init-data') || req.body?.initData || '';
    const user = await resolveDbUser(typeof initData === 'string' ? initData : '');
    if (!user || (!isStaff(user) && !(user.is_registered && user.approval_status === 'approved'))) {
      return res.status(401).json({ error: 'Требуется подтверждённый аккаунт' });
    }
    req.authUser = user;
    next();
  } catch (e) {
    console.error('Registered access check error:', e.message);
    res.status(401).json({ error: 'Требуется авторизация' });
  }
}

// Второй фактор для админки: PIN из переменной окружения ADMIN_PIN.
// Не задан — поведение прежнее (только Telegram-аутентификация).
// Задан — каждый админский запрос обязан нести заголовок x-admin-pin.
// Сравнение через хэши, чтобы длина PIN не утекала по таймингу.
// Неверные PIN считаем на весь сервер: PIN проверяется в каждом админском запросе,
// и лимит по initData обходится, если каждый раз присылать новые данные входа.
// После ADMIN_PIN_MAX_FAILS ошибок за 15 минут PIN не принимается до конца окна.
const ADMIN_PIN_FAIL_WINDOW_MS = 15 * 60 * 1000;
const ADMIN_PIN_MAX_FAILS = 20;
const adminPinFails = { start: 0, count: 0, alerted: false };

function adminPinOk(req) {
  const pin = process.env.ADMIN_PIN;
  if (!pin) return true;
  const supplied = req?.get?.('x-admin-pin') || '';
  if (!supplied) return false;
  const now = Date.now();
  if (now - adminPinFails.start > ADMIN_PIN_FAIL_WINDOW_MS) {
    adminPinFails.start = now; adminPinFails.count = 0; adminPinFails.alerted = false;
  }
  if (adminPinFails.count >= ADMIN_PIN_MAX_FAILS) return false;
  const a = crypto.createHash('sha256').update(String(supplied)).digest();
  const b = crypto.createHash('sha256').update(String(pin)).digest();
  if (crypto.timingSafeEqual(a, b)) return true;
  if (++adminPinFails.count >= ADMIN_PIN_MAX_FAILS && !adminPinFails.alerted) {
    adminPinFails.alerted = true;
    notifyAdmin('🚨 <b>Подбор PIN админки</b>\n\nСлишком много неверных PIN за 15 минут. Вход в админку закрыт на 15 минут. Если это не вы — смените ADMIN_PIN в Amvera.').catch(() => {});
  }
  return false;
}

// Сначала роль, потом PIN: иначе посторонний мог бы неверными PIN исчерпать
// общий счётчик и запереть админку настоящему админу.
async function isAdminRequest(req) {
  const initData = req.body?.initData || req.get('x-init-data') || req.query?.initData || '';
  if (!await isAdmin(typeof initData === 'string' ? initData : '')) return false;
  return adminPinOk(req);
}

async function canManageBookingsRequest(req) {
  const initData = req.body?.initData || req.get('x-init-data') || req.query?.initData || '';
  if (!await canManageBookings(typeof initData === 'string' ? initData : '')) return false;
  return adminPinOk(req);
}

// =============================================
// EMAIL-СЕРВИС
// =============================================
function createMailTransport() {
  const host = process.env.SMTP_HOST;
  const port = parseInt(process.env.SMTP_PORT || '465');
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  if (!host || !user || !pass) return null;
  return nodemailer.createTransport({ host, port, secure: port === 465, auth: { user, pass } });
}

let emailFailureAlerted = false;
async function sendDocumentEmail(subject, files, bookingInfo) {
  const transport = createMailTransport();
  const emailTo = process.env.EMAIL_SALES;
  if (!transport || !emailTo) {
    console.warn('⚠️ Email не настроен (SMTP_HOST/EMAIL_SALES). Документы не отправлены.');
    if (!emailFailureAlerted) {
      emailFailureAlerted = true;
      notifyAdmin(`⚠️ <b>Email отдела продаж не настроен</b>\n\nДокументы по брони «${subject}» НЕ ушли на почту (нет SMTP_HOST/EMAIL_SALES).\nПроверьте настройки окружения.`).catch(() => {});
    }
    return false;
  }
  try {
    const attachments = files.map(f => ({ filename: f.originalname, content: f.buffer, contentType: f.mimetype }));
    await transport.sendMail({
      from: process.env.SMTP_USER, to: emailTo, subject,
      html: `<h2>${subject}</h2>
        <p><b>Риелтор:</b> ${bookingInfo.agentName} (${bookingInfo.agentCompany})</p>
        <p><b>Телефон риелтора:</b> ${bookingInfo.agentPhone}</p><hr>
        <p><b>Покупатель:</b> ${bookingInfo.buyerName || '—'}</p>
        <p><b>Телефон покупателя:</b> ${bookingInfo.buyerPhone || '—'}</p><hr>
        <p><b>Квартира:</b> №${bookingInfo.unitNumber}, этаж ${bookingInfo.unitFloor}</p>
        <p><b>Проект:</b> ${bookingInfo.projectId}</p>
        <p><b>Цена:</b> ${bookingInfo.unitPrice} ₽</p>`,
      attachments
    });
    console.log('✅ Email sent to', emailTo);
    emailFailureAlerted = false;
    return true;
  } catch (e) {
    console.error('Email send error:', e.message);
    notifyAdmin(`🚨 <b>Письмо с документами не отправилось</b>\n\n«${subject}»: ${e.message}\nФайлы не потеряны — они прикрепляются к лиду в AmoCRM; при необходимости запросите повторную загрузку у риелтора.`).catch(() => {});
    return false;
  }
}

// =============================================
// TELEGRAM BOT NOTIFICATIONS
// =============================================
// Разметку в уведомлениях могут сломать данные партнёра (имя, агентство с «&» или «<»).
// Тогда Telegram отклоняет сообщение целиком, поэтому повторяем его простым текстом.
function htmlToPlainText(html) {
  return String(html)
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

async function sendTelegramMessage(BOT_TOKEN, body) {
  const send = async (payload) => {
    const resp = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
    });
    return resp.json();
  };
  const result = await send(body);
  if (!result.ok && /can't parse entities/i.test(result.description || '')) {
    const { parse_mode, ...rest } = body;
    return send({ ...rest, text: htmlToPlainText(body.text) });
  }
  return result;
}

async function notifyUserTelegram(telegramId, text, inlineKeyboard) {
  const BOT_TOKEN = process.env.BOT_TOKEN;
  if (!BOT_TOKEN) { console.warn('⚠️ notifyUser: BOT_TOKEN не задан'); return { ok: false, error: 'no BOT_TOKEN' }; }
  if (!telegramId) { console.warn('⚠️ notifyUser: telegramId пустой'); return { ok: false, error: 'no telegramId' }; }
  try {
    const body = { chat_id: telegramId, text, parse_mode: 'HTML' };
    if (inlineKeyboard) body.reply_markup = JSON.stringify({ inline_keyboard: inlineKeyboard });
    console.log(`📤 Sending notification to ${telegramId}...`);
    const result = await sendTelegramMessage(BOT_TOKEN, body);
    if (!result.ok) console.error(`❌ Telegram API error for ${telegramId}:`, result.description || JSON.stringify(result));
    else console.log(`✅ Notification sent to ${telegramId}`);
    return result;
  } catch (e) {
    console.error('Telegram user notify error:', e.message);
    return { ok: false, error: e.message };
  }
}

// Итог последней отправки админу в Telegram — для /api/bot/status, без chat_id.
let lastAdminTelegramNotify = null;

async function notifyAdminTelegram(text, inlineKeyboard) {
  const BOT_TOKEN = process.env.BOT_TOKEN;
  const ADMIN_CHAT_ID = process.env.ADMIN_TELEGRAM_ID;
  if (!BOT_TOKEN || !ADMIN_CHAT_ID) {
    console.warn('⚠️ Telegram уведомление не отправлено');
    lastAdminTelegramNotify = { at: new Date().toISOString(), ok: false, error: 'не задан ADMIN_TELEGRAM_ID или BOT_TOKEN' };
    return { ok: false };
  }
  try {
    const body = { chat_id: ADMIN_CHAT_ID, text, parse_mode: 'HTML' };
    if (inlineKeyboard) body.reply_markup = JSON.stringify({ inline_keyboard: inlineKeyboard });
    const result = await sendTelegramMessage(BOT_TOKEN, body);
    if (!result.ok) console.error('❌ Telegram admin notify error:', result.description || JSON.stringify(result));
    lastAdminTelegramNotify = { at: new Date().toISOString(), ok: !!result.ok, error: result.ok ? null : (result.description || 'нет ответа') };
    return result;
  } catch (e) {
    console.error('Telegram notify error:', e.message);
    lastAdminTelegramNotify = { at: new Date().toISOString(), ok: false, error: e.message };
    return { ok: false };
  }
}

// Уведомление о заявке запоминаем, чтобы убрать его из чата, как только по заявке
// решили — в админке или кнопкой. Иначе чат админа копит сотни старых заявок.
async function notifyAdminAboutApplication(userId, text, keyboard) {
  const [tg, max] = await notifyAdmin(text, keyboard);
  const rows = [];
  const tgMsg = tg.status === 'fulfilled' ? tg.value?.result : null;
  if (tgMsg?.message_id) rows.push(['telegram', String(tgMsg.chat?.id ?? process.env.ADMIN_TELEGRAM_ID), String(tgMsg.message_id)]);
  const maxMid = max.status === 'fulfilled' ? max.value?.data?.message?.body?.mid : null;
  if (maxMid) rows.push(['max', String(process.env.ADMIN_MAX_ID || ''), String(maxMid)]);
  for (const [platform, chatId, messageId] of rows) {
    await pool.query(
      'INSERT INTO admin_notifications (user_id, platform, chat_id, message_id) VALUES ($1, $2, $3, $4)',
      [userId, platform, chatId, messageId]
    ).catch(e => console.error('admin_notifications insert:', e.message));
  }
}

async function clearApplicationNotifications(userId) {
  try {
    const res = await pool.query('DELETE FROM admin_notifications WHERE user_id = $1 RETURNING platform, chat_id, message_id', [userId]);
    for (const n of res.rows) {
      if (n.platform === 'telegram' && process.env.BOT_TOKEN) {
        const r = await fetch(`https://api.telegram.org/bot${process.env.BOT_TOKEN}/deleteMessage`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: n.chat_id, message_id: Number(n.message_id) }),
        }).then(x => x.json()).catch(e => ({ ok: false, description: e.message }));
        if (!r.ok) console.warn('[Telegram] уведомление о заявке не удалено:', r.description);
      } else if (n.platform === 'max') {
        const r = await _maxApiCall('DELETE', `/messages?message_id=${encodeURIComponent(n.message_id)}`);
        if (!r.ok) console.warn('[MAX] уведомление о заявке не удалено:', r.error);
      }
    }
  } catch (e) { console.error('clearApplicationNotifications:', e.message); }
}

// =============================================
// УНИВЕРСАЛЬНЫЕ УВЕДОМЛЕНИЯ (Telegram + MAX)
// =============================================
// Принимает либо объект пользователя из БД (с полями telegram_id, max_id, platform),
// либо просто id одной из платформ. Маршрутизирует уведомление автоматически.
async function notifyUser(userOrId, text, inlineKeyboard) {
  // Если передан примитив — считаем Telegram (обратная совместимость)
  if (typeof userOrId === 'number' || typeof userOrId === 'string') {
    return notifyUserTelegram(userOrId, text, inlineKeyboard);
  }
  if (!userOrId || typeof userOrId !== 'object') {
    return { ok: false, error: 'invalid recipient' };
  }
  const platform = userOrId.platform || (userOrId.telegram_id ? 'telegram' : userOrId.max_id ? 'max' : null);
  if (platform === 'max' && userOrId.max_id) {
    return sendMaxMessage(userOrId.max_id, text, buildMaxInlineKeyboard(inlineKeyboard));
  }
  if (platform === 'telegram' && userOrId.telegram_id) {
    return notifyUserTelegram(userOrId.telegram_id, text, inlineKeyboard);
  }
  // Fallback: пробуем оба, что найдётся
  if (userOrId.telegram_id) return notifyUserTelegram(userOrId.telegram_id, text, inlineKeyboard);
  if (userOrId.max_id) return sendMaxMessage(userOrId.max_id, text, buildMaxInlineKeyboard(inlineKeyboard));
  return { ok: false, error: 'no platform id on user' };
}

async function notifyAdmin(text, inlineKeyboard) {
  // Дублируем уведомление во все настроенные каналы (TG + MAX), не блокируя друг друга
  const results = await Promise.allSettled([
    notifyAdminTelegram(text, inlineKeyboard),
    isMaxEnabled() ? notifyAdminMax(text, inlineKeyboard) : Promise.resolve({ ok: false, skipped: true }),
  ]);
  return results;
}

// =============================================
// ОЧЕРЕДЬ МАССОВЫХ РАССЫЛОК
// =============================================
// Telegram принимает ~30 сообщений/сек; залп «всем сразу» на большой базе
// приводит к 429 и молчаливой потере уведомлений. Шлём по одному с паузой,
// на 429 ждём указанный Telegram'ом retry_after и повторяем один раз.
const NOTIFY_BATCH_DELAY_MS = Math.max(20, parseInt(process.env.NOTIFY_BATCH_DELAY_MS || '40', 10) || 40);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function notifyUsersQueued(users, text, inlineKeyboard, label = 'рассылка') {
  let sent = 0, failed = 0;
  for (const u of users) {
    try {
      let result = await notifyUser(u, text, inlineKeyboard);
      const retryAfter = result?.parameters?.retry_after;
      if (result?.ok === false && retryAfter) {
        await sleep((Number(retryAfter) + 1) * 1000);
        result = await notifyUser(u, text, inlineKeyboard);
      }
      if (result?.ok === false) failed++; else sent++;
    } catch { failed++; }
    await sleep(NOTIFY_BATCH_DELAY_MS);
  }
  console.log(`📨 Массовая ${label} завершена: доставлено ${sent}, не доставлено ${failed} (всего ${users.length})`);
  if (failed > 0 && failed >= users.length * 0.2) {
    notifyAdmin(`⚠️ <b>Рассылка дошла не всем</b>\n\n${label}: доставлено ${sent} из ${users.length}.\nЧасть пользователей могла заблокировать бота — это нормально; если цифра неожиданно большая, проверьте логи.`).catch(() => {});
  }
  return { sent, failed };
}

// =============================================
// АУДИТ-ЛОГ
// =============================================
// Пишет след действия в audit_log. Никогда не бросает и не блокирует основной
// поток: сбой записи лога не должен ломать само действие.
function logAudit(actor, action, targetType, targetId, details) {
  const actorId = actor?.id ?? null;
  const actorName = actor
    ? [actor.first_name, actor.last_name].filter(Boolean).join(' ') || actor.username || String(actor.telegram_id || actor.max_id || '')
    : null;
  pool.query(
    'INSERT INTO audit_log (actor_user_id, actor_name, action, target_type, target_id, details) VALUES ($1, $2, $3, $4, $5, $6)',
    [actorId, actorName, action, targetType || null, targetId != null ? String(targetId) : null, details ? JSON.stringify(details) : null]
  ).catch(e => console.error('audit_log write error:', e.message));
}

// Вариант для админских эндпоинтов: резолвит действующего пользователя из запроса.
// Если резолв не удался (например, PIN-запрос без initData) — пишет действие без актора.
async function logAuditFromRequest(req, action, targetType, targetId, details) {
  try {
    const initData = req.body?.initData || req.get('x-init-data') || req.query?.initData || '';
    const actor = initData ? await resolveDbUser(typeof initData === 'string' ? initData : '') : null;
    logAudit(actor, action, targetType, targetId, details);
  } catch (e) {
    logAudit(null, action, targetType, targetId, details);
  }
}

function normalizePhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (!digits) return null;
  if (digits.length === 10) return `7${digits}`;
  if (digits.length === 11 && digits.startsWith('8')) return `7${digits.slice(1)}`;
  return digits;
}

// =============================================
// WEBHOOK REGISTRATION
// Как бот получает сообщения: 'polling' (сервер сам забирает их у мессенджера) или
// 'webhook' (мессенджер стучится к нам). По умолчанию polling: после переезда Amvera
// серверы Telegram не могут до нас достучаться, а исходящие запросы проходят.
const TELEGRAM_UPDATES_MODE = process.env.TELEGRAM_UPDATES === 'webhook' ? 'webhook' : 'polling';
const MAX_UPDATES_MODE = process.env.MAX_UPDATES === 'webhook' ? 'webhook' : 'polling';
const telegramPolling = createPollingStatus();
const maxPolling = createPollingStatus();

// =============================================
// Секрет вебхука: Telegram присылает его в заголовке каждого обновления, и чужой
// POST на /api/telegram-webhook (например, поддельное «одобрить заявку») отсекается.
// Если переменная не задана, секрет выводится из токена бота — он и так есть только у нас.
function telegramWebhookSecret() {
  if (process.env.TELEGRAM_WEBHOOK_SECRET) return process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!process.env.BOT_TOKEN) return null;
  return crypto.createHash('sha256').update('tg-webhook:' + process.env.BOT_TOKEN).digest('hex');
}

async function registerWebhook() {
  const BOT_TOKEN = process.env.BOT_TOKEN;
  const WEBHOOK_URL = process.env.WEBHOOK_URL;
  if (!BOT_TOKEN || !WEBHOOK_URL) { console.warn('⚠️ WEBHOOK_URL не задан, webhook не зарегистрирован'); return; }
  try {
    const resp = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/setWebhook`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      // allowed_updates задаём явно: если его не передать, Telegram оставит
      // прежнюю настройку, и при старом ограничении на callback_query
      // сообщения /start от новых пользователей просто не дойдут.
      body: JSON.stringify({
        url: `${WEBHOOK_URL}/api/telegram-webhook`,
        allowed_updates: ['message', 'callback_query'],
        secret_token: telegramWebhookSecret(),
      })
    });
    const result = await resp.json();
    lastWebhookRegistration = { at: new Date().toISOString(), ok: !!result.ok, description: result.description || null };
    console.log('🔗 Webhook:', result.ok ? 'registered' : result.description);
    if (!result.ok) notifyAdmin(`⚠️ <b>Вебхук Telegram не зарегистрирован</b>\n\n${escapeHtml(result.description || 'без описания')}`).catch(() => {});
    return result.ok;
  } catch (e) {
    lastWebhookRegistration = { at: new Date().toISOString(), ok: false, description: e.message };
    console.error('Webhook error:', e.message);
    return false;
  }
}

// Что видно о боте без доступа к логам: последняя регистрация вебхука, последнее
// входящее обновление и последний ответ на /start. Без токенов и персональных данных.
let lastWebhookRegistration = null;
let lastTelegramUpdate = null;
let lastStartReply = null;

// Обновление пришло без нашего секрета — значит, регистрация вебхука при старте
// не дошла до Telegram. Пробуем ещё раз, но не чаще раза в 10 минут.
let lastWebhookRepair = 0;
function repairWebhookRegistration() {
  if (Date.now() - lastWebhookRepair < 10 * 60 * 1000) return;
  lastWebhookRepair = Date.now();
  registerWebhook().catch(() => {});
}

// =============================================
// ИНИЦИАЛИЗАЦИЯ БД
// =============================================
const initDb = async () => {
  try {
    await pool.query('SELECT 1');
    console.log('✅ Connected to Database (Pool)');

    // --- Таблицы ---
    await pool.query(`CREATE TABLE IF NOT EXISTS users (id SERIAL PRIMARY KEY, telegram_id BIGINT UNIQUE NOT NULL, username TEXT, first_name TEXT, balance INT DEFAULT 0, phone TEXT, company TEXT, is_registered BOOLEAN DEFAULT FALSE, is_admin BOOLEAN DEFAULT FALSE, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);`);
    await pool.query(`CREATE TABLE IF NOT EXISTS news (id SERIAL PRIMARY KEY, title TEXT NOT NULL, text TEXT NOT NULL, image_url TEXT, project_name TEXT, progress INT DEFAULT 0, checklist JSONB, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);`);
    await pool.query(`CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, floors INT DEFAULT 1, units_per_floor INT DEFAULT 4, image_url TEXT, feed_url TEXT);`);
    await pool.query(`CREATE TABLE IF NOT EXISTS units (id TEXT PRIMARY KEY, project_id TEXT, floor INT, number TEXT, rooms INT, area NUMERIC, price NUMERIC, status TEXT, plan_image_url TEXT, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);`);
    await pool.query(`CREATE TABLE IF NOT EXISTS products (id SERIAL PRIMARY KEY, title TEXT NOT NULL, price INT NOT NULL, currency TEXT DEFAULT 'SILVER', image_url TEXT, is_active BOOLEAN DEFAULT TRUE, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);`);
    await pool.query(`CREATE TABLE IF NOT EXISTS orders (id SERIAL PRIMARY KEY, user_id INT, product_id INT, price INT, currency TEXT, status TEXT DEFAULT 'NEW', created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);`);
    await pool.query(`CREATE TABLE IF NOT EXISTS quests (id SERIAL PRIMARY KEY, type TEXT NOT NULL, title TEXT NOT NULL, reward_xp INT DEFAULT 0, reward_amount INT DEFAULT 0, reward_currency TEXT DEFAULT 'SILVER', is_active BOOLEAN DEFAULT TRUE, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);`);
    await pool.query(`CREATE TABLE IF NOT EXISTS quest_completions (id SERIAL PRIMARY KEY, user_id INT NOT NULL, quest_id INT NOT NULL, completed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);`);
    await pool.query(`CREATE TABLE IF NOT EXISTS bookings (id SERIAL PRIMARY KEY, user_id INT NOT NULL, unit_id TEXT NOT NULL, project_id TEXT, user_phone TEXT, user_name TEXT, user_company TEXT, status TEXT DEFAULT 'PENDING', amocrm_lead_id TEXT, amocrm_synced BOOLEAN DEFAULT FALSE, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);`);

    // --- Новые таблицы: События ---
    await pool.query(`CREATE TABLE IF NOT EXISTS events (id SERIAL PRIMARY KEY, title TEXT NOT NULL, description TEXT, date DATE NOT NULL, time TEXT, type TEXT DEFAULT 'TOUR', spots_total INT DEFAULT 30, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);`);
    await pool.query(`CREATE TABLE IF NOT EXISTS event_registrations (id SERIAL PRIMARY KEY, event_id INT NOT NULL REFERENCES events(id) ON DELETE CASCADE, user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, UNIQUE(event_id, user_id));`);

    // --- Новая таблица: Ипотечные программы ---
    await pool.query(`CREATE TABLE IF NOT EXISTS mortgage_programs (id SERIAL PRIMARY KEY, name TEXT NOT NULL, rate NUMERIC NOT NULL, min_payment INT DEFAULT 10, max_term INT DEFAULT 30, description TEXT, is_active BOOLEAN DEFAULT TRUE, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);`);

    // --- Миграции ---
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS gold_balance INT DEFAULT 0;');
    // Магазин: остаток приза (NULL — без ограничения) и разбор заявок админом
    await pool.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS stock INT;');
    await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS reviewed_by INT;');
    await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMP;');
    await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS review_note TEXT;');
    await ensureGoldSchema(pool);
    await ensurePrizeSchema(pool);
    await seedPrizeCatalog(pool);
    await pool.query('ALTER TABLE news ADD COLUMN IF NOT EXISTS project_name TEXT;');
    await pool.query('ALTER TABLE news ADD COLUMN IF NOT EXISTS progress INT DEFAULT 0;');
    await pool.query('ALTER TABLE news ADD COLUMN IF NOT EXISTS checklist JSONB;');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT;');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS is_admin BOOLEAN DEFAULT FALSE;');
    await pool.query('ALTER TABLE projects ADD COLUMN IF NOT EXISTS image_url TEXT;');
    await pool.query('ALTER TABLE projects ADD COLUMN IF NOT EXISTS feed_url TEXT;');
    await pool.query('ALTER TABLE projects ADD COLUMN IF NOT EXISTS feed_synced_at TIMESTAMP;');
    // Валидаторы фида: позволяют не скачивать и не переразбирать то, что не изменилось
    await pool.query('ALTER TABLE projects ADD COLUMN IF NOT EXISTS feed_etag TEXT;');
    await pool.query('ALTER TABLE projects ADD COLUMN IF NOT EXISTS feed_last_modified TEXT;');
    await pool.query('ALTER TABLE projects ADD COLUMN IF NOT EXISTS feed_hash TEXT;');
    // Архив: распроданный проект не синхронизируется и не показывается риелторам,
    // но его сделки и история остаются нетронутыми
    await pool.query('ALTER TABLE projects ADD COLUMN IF NOT EXISTS is_archived BOOLEAN DEFAULT FALSE;');
    await pool.query('ALTER TABLE projects ADD COLUMN IF NOT EXISTS archived_at TIMESTAMP;');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS xp_points INT DEFAULT 0;');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS deals_closed INT DEFAULT 0;');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS last_name TEXT;');
    await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS company_type TEXT DEFAULT 'agency';");
    await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS approval_status TEXT DEFAULT 'none';");
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url TEXT;');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen_news_at TIMESTAMP;');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS can_manage_bookings BOOLEAN DEFAULT FALSE;');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_normalized TEXT;');
    await pool.query("ALTER TABLE bookings ADD COLUMN IF NOT EXISTS stage TEXT DEFAULT 'INIT';");
    await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS passport_sent BOOLEAN DEFAULT FALSE;');
    await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS passport_sent_at TIMESTAMP;');
    await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS docs_sent BOOLEAN DEFAULT FALSE;');
    await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS docs_sent_at TIMESTAMP;');
    await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS buyer_name TEXT;');
    await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS buyer_phone TEXT;');
    await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS expires_at TIMESTAMP;');
    await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS reminder_12h_sent BOOLEAN DEFAULT FALSE;');
    await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS reminder_6h_sent BOOLEAN DEFAULT FALSE;');
    await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS expired_at TIMESTAMP;');
    await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS cancel_reason TEXT;');
    await pool.query('ALTER TABLE units ADD COLUMN IF NOT EXISTS section TEXT;');
    // 152-ФЗ: согласия на обработку ПДн
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS consent_pd BOOLEAN DEFAULT FALSE;');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS consent_pd_at TIMESTAMP;');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS consent_pd_version TEXT;');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS consent_pd_ip_hash TEXT;');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS consent_pd_user_agent TEXT;');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS marketing_consent BOOLEAN DEFAULT FALSE;');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS marketing_consent_at TIMESTAMP;');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS marketing_consent_version TEXT;');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS leaderboard_consent BOOLEAN DEFAULT FALSE;');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS leaderboard_consent_at TIMESTAMP;');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS leaderboard_consent_version TEXT;');
    // Согласие покупателя на обработку ПДн. Раньше галочку ставил риелтор —
    // то есть согласие давал не тот человек. Теперь фиксируем факт от самого
    // покупателя: когда, с какого адреса и под какой редакцией текста.
    await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS buyer_consent BOOLEAN DEFAULT FALSE;');
    await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS buyer_consent_at TIMESTAMP;');
    await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS buyer_consent_ip_hash TEXT;');
    await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS buyer_consent_user_agent TEXT;');
    await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS buyer_consent_version TEXT;');
    await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS consent_token TEXT;');
    await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS consent_token_expires TIMESTAMP;');
    await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_bookings_consent_token ON bookings(consent_token) WHERE consent_token IS NOT NULL;');
    await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS consent_transfer BOOLEAN DEFAULT FALSE;');
    await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS consent_transfer_at TIMESTAMP;');
    // Бронь продублирована в Profitbase застройщика (статус квартиры BOOKED)
    await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS profitbase_reserved BOOLEAN DEFAULT FALSE;');
    // Агент и клиент записаны в поля карточки квартиры в Profitbase
    await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS profitbase_fields_ok BOOLEAN DEFAULT FALSE;');
    // Заявка на бронь: риелтор выбрал квартиру и покупателя, но квартира НЕ удерживается.
    // Бронь появляется только когда покупатель по ссылке дал согласие и загрузил паспорт.
    await pool.query(`CREATE TABLE IF NOT EXISTS booking_requests (
      id SERIAL PRIMARY KEY, user_id INT NOT NULL, unit_id TEXT NOT NULL, project_id TEXT,
      buyer_name TEXT, buyer_phone TEXT, status TEXT NOT NULL DEFAULT 'OPEN',
      consent_token TEXT, consent_token_expires TIMESTAMP,
      buyer_consent BOOLEAN DEFAULT FALSE, buyer_consent_at TIMESTAMP, buyer_consent_ip_hash TEXT,
      buyer_consent_user_agent TEXT, buyer_consent_version TEXT,
      booking_id INT, created_at TIMESTAMP DEFAULT NOW(), closed_at TIMESTAMP
    );`);
    await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_booking_requests_token ON booking_requests(consent_token) WHERE consent_token IS NOT NULL;');
    await pool.query("CREATE INDEX IF NOT EXISTS idx_booking_requests_open ON booking_requests(unit_id) WHERE status = 'OPEN';");
    // 38-ФЗ: застройщик проекта (рекламная пометка)
    await pool.query('ALTER TABLE projects ADD COLUMN IF NOT EXISTS developer_name TEXT;');
    // Ход строительства: процент, этап и срок вносит админ по данным застройщика.
    // progress_as_of — дата, на которую цифра актуальна; выводится подписью под шкалой.
    await pool.query('ALTER TABLE projects ADD COLUMN IF NOT EXISTS construction_progress INT;');
    await pool.query('ALTER TABLE projects ADD COLUMN IF NOT EXISTS construction_stage TEXT;');
    await pool.query('ALTER TABLE projects ADD COLUMN IF NOT EXISTS completion_date TEXT;');
    await pool.query('ALTER TABLE projects ADD COLUMN IF NOT EXISTS progress_as_of DATE;');
    await pool.query('ALTER TABLE news ADD COLUMN IF NOT EXISTS video_url TEXT;');
    // Новости, импортированные с сайта застройщика: по source_url не дублируем
    await pool.query('ALTER TABLE news ADD COLUMN IF NOT EXISTS source_url TEXT;');
    await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_news_source_url ON news(source_url) WHERE source_url IS NOT NULL;');
    // Подтверждение владения номером. NULL — номер введён руками и не проверен
    // (все существующие пользователи и заявки остаются с NULL, бэкфилла нет).
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_verified_at TIMESTAMP;');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_verified_source TEXT;');
    // Куда «уехала» запись при слиянии аккаунтов. Строка-источник больше не удаляется —
    // остаётся со статусом 'linked' как след в аудите (152-ФЗ) и для разбора спорных случаев.
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS merged_into_user_id INT;');

    // --- Идентичности: «один аккаунт — много способов входа» ---
    // Таблица делает правило ограничением схемы, а не результатом удачного слияния:
    // один внешний ID не может принадлежать двум аккаунтам, а у аккаунта не может
    // быть двух ID одного мессенджера. Колонки users.telegram_id/max_id пока живут
    // как есть — на них завязаны рассылки и десятки запросов; здесь ведётся синхронная
    // копия, а чтение идёт сначала отсюда.
    await pool.query(`CREATE TABLE IF NOT EXISTS admin_notifications (
      id SERIAL PRIMARY KEY,
      user_id INT NOT NULL,
      platform TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT NOW()
    );`);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_admin_notifications_user ON admin_notifications(user_id);');
    await pool.query(`CREATE TABLE IF NOT EXISTS user_identities (
      id SERIAL PRIMARY KEY,
      user_id INT NOT NULL,
      provider TEXT NOT NULL,
      provider_user_id TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );`);
    await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_identities_provider ON user_identities(provider, provider_user_id);');
    await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_identities_user_provider ON user_identities(user_id, provider);');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_identities_user ON user_identities(user_id);');
    // Перенос существующих привязок. Слитые записи уже обнулены (telegram_id/max_id = NULL),
    // поэтому в таблицу не попадут. Повторный запуск ничего не ломает.
    try {
      await pool.query(`
        INSERT INTO user_identities (user_id, provider, provider_user_id)
        SELECT id, 'telegram', telegram_id::text FROM users WHERE telegram_id IS NOT NULL
        ON CONFLICT DO NOTHING;
      `);
      await pool.query(`
        INSERT INTO user_identities (user_id, provider, provider_user_id)
        SELECT id, 'max', max_id::text FROM users WHERE max_id IS NOT NULL
        ON CONFLICT DO NOTHING;
      `);
    } catch (e) {
      console.error('[migration] бэкфилл user_identities не прошёл:', e.message);
    }

    // Одноразовые коды привязки второго мессенджера к существующему аккаунту
    await pool.query(`CREATE TABLE IF NOT EXISTS account_link_codes (
      id SERIAL PRIMARY KEY,
      user_id INT NOT NULL,
      code_hash TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      expires_at TIMESTAMP NOT NULL,
      used_at TIMESTAMP,
      used_by_user_id INT
    );`);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_link_codes_hash ON account_link_codes(code_hash) WHERE used_at IS NULL;');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_link_codes_user ON account_link_codes(user_id);');

    // --- MAX Messenger platform support (dual-platform: Telegram + MAX) ---
    // Колонка max_id — внешний ID пользователя в мессенджере MAX (аналог telegram_id)
    // Колонка platform — на какой платформе изначально зарегистрировался пользователь
    // ВАЖНО: telegram_id остаётся как был, но теперь допускает NULL (для MAX-юзеров)
    await pool.query('ALTER TABLE users ALTER COLUMN telegram_id DROP NOT NULL;').catch(e => {
      // Не критично — на новой БД constraint мог не существовать
      if (!/does not exist/i.test(e.message)) console.warn('[migration] drop NOT NULL telegram_id:', e.message);
    });
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS max_id BIGINT;');
    await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS platform TEXT DEFAULT 'telegram';");
    // Уникальный индекс на max_id (отдельно, partial — чтобы NULL не конфликтовали)
    await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_max_id ON users(max_id) WHERE max_id IS NOT NULL;');
    // Constraint: должен быть указан хотя бы один внешний ID
    // Не добавляем CHECK constraint напрямую, т.к. он может уронить существующие строки
    // при наличии аномалий. Логика гарантируется на уровне приложения.

    // --- Миссии (автоматические достижения) ---
    await pool.query(`CREATE TABLE IF NOT EXISTS missions (
      id SERIAL PRIMARY KEY,
      code TEXT UNIQUE NOT NULL,
      title TEXT NOT NULL,
      description TEXT,
      reward_amount INT DEFAULT 0,
      reward_currency TEXT DEFAULT 'SILVER',
      target_count INT DEFAULT 1,
      category TEXT DEFAULT 'general',
      icon TEXT DEFAULT 'star',
      sort_order INT DEFAULT 0
    );`);
    await pool.query(`CREATE TABLE IF NOT EXISTS user_missions (
      id SERIAL PRIMARY KEY,
      user_id INT NOT NULL REFERENCES users(id),
      mission_id INT NOT NULL REFERENCES missions(id),
      progress INT DEFAULT 0,
      completed BOOLEAN DEFAULT FALSE,
      completed_at TIMESTAMP,
      rewarded BOOLEAN DEFAULT FALSE,
      UNIQUE(user_id, mission_id)
    );`);
    // PWA-токен для авторизации вне Telegram
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS pwa_token TEXT;');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS pwa_token_used_at TIMESTAMP;');
    // Токены, выданные до появления отметки, считаем свежими с момента выкатки,
    // иначе протухание выбросило бы из браузера всех разом.
    await pool.query('UPDATE users SET pwa_token_used_at = NOW() WHERE pwa_token IS NOT NULL AND pwa_token_used_at IS NULL;');
    // Трекинг входов для миссии серий
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_date DATE;');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS login_streak INT DEFAULT 0;');

    // --- Индексы ---
    await pool.query('CREATE INDEX IF NOT EXISTS idx_users_tg ON users(telegram_id);');
    await pool.query(`
      UPDATE users
      SET phone_normalized = CASE
        WHEN length(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g')) = 10
          THEN '7' || regexp_replace(COALESCE(phone, ''), '\\D', '', 'g')
        WHEN length(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g')) = 11
          AND left(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 1) = '8'
          THEN '7' || substring(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g') from 2)
        WHEN regexp_replace(COALESCE(phone, ''), '\\D', '', 'g') != ''
          THEN regexp_replace(COALESCE(phone, ''), '\\D', '', 'g')
        ELSE NULL
      END
      WHERE phone_normalized IS NULL AND phone IS NOT NULL
    `);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_users_phone_normalized ON users(phone_normalized) WHERE phone_normalized IS NOT NULL;');
    // Уникальность телефона среди ОДОБРЕННЫХ пользователей.
    // Индекс намеренно частичный: pending-заявка на привязку второго мессенджера
    // имеет тот же номер, что и основной аккаунт, и должна оставаться легальной.
    // Если индекс не создался — в базе уже есть задвоение; не роняем старт,
    // а печатаем конкретные номера и id, чтобы разобрать их руками.
    try {
      await pool.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone_approved
        ON users(phone_normalized)
        WHERE phone_normalized IS NOT NULL AND approval_status = 'approved';
      `);
    } catch (e) {
      console.error('[migration] idx_users_phone_approved не создан:', e.message);
      const dupes = await pool.query(`
        SELECT phone_normalized, array_agg(id ORDER BY id) AS ids
        FROM users
        WHERE phone_normalized IS NOT NULL AND approval_status = 'approved'
        GROUP BY phone_normalized
        HAVING count(*) > 1
      `).catch(() => ({ rows: [] }));
      for (const row of dupes.rows) {
        console.error(`[migration] ДУБЛЬ телефона ${row.phone_normalized} → users.id: ${row.ids.join(', ')}`);
      }
    }
    await pool.query('CREATE INDEX IF NOT EXISTS idx_units_proj ON units(project_id);');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_book_unit ON bookings(unit_id);');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_book_user ON bookings(user_id);');
    await pool.query(`
      UPDATE bookings
      SET expires_at = created_at + ($1::int * INTERVAL '1 hour')
      WHERE expires_at IS NULL
        AND COALESCE(stage, 'INIT') NOT IN ('CANCELLED', 'COMPLETE')
    `, [BOOKING_HOLD_HOURS]);
    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_bookings_expires_at
      ON bookings(expires_at)
      WHERE COALESCE(stage, 'INIT') NOT IN ('CANCELLED', 'COMPLETE')
    `);
    // Жёсткая защита от двойной брони: PostgreSQL физически не даст
    // создать две активные брони на одну квартиру даже при параллельных запросах.
    await pool.query(`
      WITH ranked AS (
        SELECT id, unit_id, ROW_NUMBER() OVER (
          PARTITION BY unit_id
          ORDER BY
            CASE COALESCE(stage, 'INIT')
              WHEN 'COMPLETE' THEN 4
              WHEN 'DOCS_SENT' THEN 3
              WHEN 'PASSPORT_SENT' THEN 2
              WHEN 'INIT' THEN 1
              ELSE 0
            END DESC,
            created_at DESC,
            id DESC
        ) AS rn
        FROM bookings
        WHERE COALESCE(stage, 'INIT') != 'CANCELLED'
      )
      UPDATE bookings b
      SET stage = 'CANCELLED'
      FROM ranked r
      WHERE b.id = r.id AND r.rn > 1
    `);
    await pool.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_bookings_one_active_per_unit
      ON bookings(unit_id)
      WHERE COALESCE(stage, 'INIT') != 'CANCELLED'
    `);
    await pool.query(`
      UPDATE units u
      SET status = 'BOOKED'
      WHERE status = 'FREE'
        AND EXISTS (
          SELECT 1 FROM bookings b
          WHERE b.unit_id = u.id AND COALESCE(b.stage, 'INIT') != 'CANCELLED'
        )
    `);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_news_date ON news(created_at);');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_ev_date ON events(date);');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_evreg ON event_registrations(event_id, user_id);');

    // --- События: приватные + дедлайн RSVP ---
    await pool.query('ALTER TABLE events ADD COLUMN IF NOT EXISTS is_private BOOLEAN DEFAULT FALSE;');
    await pool.query('ALTER TABLE events ADD COLUMN IF NOT EXISTS rsvp_deadline TIMESTAMP;');
    await pool.query(`CREATE TABLE IF NOT EXISTS event_invitations (
      id SERIAL PRIMARY KEY,
      event_id INT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(event_id, user_id)
    );`);
    // --- Ипотека: мин. первоначальный взнос (глобальная настройка) ---
    await pool.query(`CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );`);
    await pool.query(`INSERT INTO app_settings (key, value) VALUES ('min_down_payment_percent', '10') ON CONFLICT DO NOTHING;`);
    // Агентское вознаграждение убрано из приложения. Ставку удаляем из базы, иначе
    // публичный GET /api/settings начал бы отдавать её всем.
    await pool.query(`DELETE FROM app_settings WHERE key = 'commission_percent';`);
    // Текст согласия покупателя. Редактируется в админке без релиза: формулировку
    // правит юрист, а версия меняется вместе с текстом, чтобы в аудите было видно,
    // под какой редакцией человек подписался.
    await pool.query(`INSERT INTO app_settings (key, value) VALUES ('buyer_consent_version', '1') ON CONFLICT DO NOTHING;`);
    // Стандартная редакция, чтобы покупатель мог дать согласие с первого дня.
    // Пишется только если текста ещё нет — правка в админке её не перетрёт.
    await pool.query(`INSERT INTO app_settings (key, value) VALUES ('buyer_consent_text', $1) ON CONFLICT DO NOTHING;`, [DEFAULT_BUYER_CONSENT_TEXT]);

    // --- Аудит-лог: кто, что и с чем сделал. Append-only, никогда не чистится кодом приложения ---
    await pool.query(`CREATE TABLE IF NOT EXISTS audit_log (
      id SERIAL PRIMARY KEY,
      actor_user_id INT,
      actor_name TEXT,
      action TEXT NOT NULL,
      target_type TEXT,
      target_id TEXT,
      details JSONB,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );`);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_audit_log_created ON audit_log (created_at DESC);');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_audit_log_actor ON audit_log (actor_user_id);');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_audit_log_action ON audit_log (action);');
    await initSalesOffice(pool);
    await initSalesAccess(pool);

    // Обновляем developer_name для известных проектов
    await pool.query(`UPDATE projects SET developer_name = 'ООО СЗ «ХОРОШОЗДЕСЬ»' WHERE id = 'mnh' AND developer_name IS NULL`);

    // Одноразовая чистка: в работе остаются только Харизма и Манхэттен.
    // Не удаляем, а архивируем — синхронизация фида прекращается и риелторы проект
    // не видят, но сделки, брони и статистика остаются нетронутыми. Вернуть проект
    // можно кнопкой в админке; повторно чистка не сработает — стоит отметка в app_settings.
    // Сверяем по названию, а не по id: id проектам присваивает админ при импорте фида.
    const PROJECTS_CLEANUP_KEY = 'projects_cleanup_only_hrz_mnh';
    const cleanupDone = await pool.query('SELECT 1 FROM app_settings WHERE key = $1', [PROJECTS_CLEANUP_KEY]);
    if (cleanupDone.rows.length === 0) {
      const archived = await pool.query(`
        UPDATE projects SET is_archived = TRUE, archived_at = NOW()
        WHERE COALESCE(is_archived, FALSE) = FALSE
          AND lower(name) NOT LIKE '%харизм%'
          AND lower(name) NOT LIKE '%манх%'
        RETURNING id, name`);
      await pool.query(
        `INSERT INTO app_settings (key, value) VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()`,
        [PROJECTS_CLEANUP_KEY, new Date().toISOString()]
      );
      if (archived.rows.length > 0) {
        console.log(`🗂 В архив: ${archived.rows.map(r => `${r.name} (${r.id})`).join(', ')}`);
      }
    }

    const questCheck = await pool.query('SELECT count(*) FROM quests');
    if (parseInt(questCheck.rows[0].count) === 0) {
      await pool.query(`INSERT INTO quests (type, title, reward_xp, reward_amount, reward_currency) VALUES
        ('SHARE', 'Репост новости клуба', 50, 100, 'SILVER'),
        ('TEST', 'Тест: Планировки ЖК Харизма', 100, 200, 'SILVER')
      ON CONFLICT DO NOTHING`);
    }

    // Сид миссий
    const missionCheck = await pool.query('SELECT count(*) FROM missions');
    if (parseInt(missionCheck.rows[0].count) === 0) {
      await pool.query(`INSERT INTO missions (code, title, description, reward_amount, reward_currency, target_count, category, icon, sort_order) VALUES
        ('first_booking',    'Первая бронь',          'Забронируйте свою первую квартиру',            200,  'SILVER', 1,  'booking',  'key',       1),
        ('bookings_5',       'Пять броней',           'Забронируйте 5 квартир',                       500,  'SILVER', 5,  'booking',  'layers',    2),
        ('bookings_10',      'Десять броней',         'Забронируйте 10 квартир',                      1000, 'SILVER', 10, 'booking',  'trophy',    3),
        ('bookings_25',      'Четверть сотни',        'Забронируйте 25 квартир',                      2000, 'SILVER', 25, 'booking',  'crown',     4),
        ('multi_project',    'Мультипроект',          'Забронируйте квартиры в 2 разных ЖК',          300,  'SILVER', 2,  'explore',  'map',       5),
        ('all_projects',     'Покоритель всех ЖК',   'Продайте квартиры в 2 разных ЖК',              5,    'GOLD',   2,  'explore',  'globe',     6),
        ('login_streak_7',   'Неделя активности',     'Заходите в приложение 7 дней подряд',           300,  'SILVER', 7,  'loyalty',  'flame',     8),
        ('login_streak_30',  'Месяц верности',        'Заходите в приложение 30 дней подряд',          1000, 'SILVER', 30, 'loyalty',  'fire',      9)
      ON CONFLICT (code) DO NOTHING`);
    }
    // Золото — только за подтверждённые продажи. Квест «Продать квартиру» выдавал его
    // по нажатию кнопки, а миссии за брони и входы — за действия, которые легко накрутить
    // (наделать броней и отменить). Переводим их на серебро; квесты-продажи выключаем:
    // продажу засчитывает только подтверждение сделки.
    await pool.query(`UPDATE quests SET is_active = FALSE WHERE type = 'DEAL' AND is_active = TRUE`);
    await pool.query(`UPDATE quests SET reward_currency = 'SILVER' WHERE reward_currency = 'GOLD'`);
    await pool.query(`UPDATE missions SET reward_currency = 'SILVER', reward_amount = 2000 WHERE code = 'bookings_25' AND reward_currency = 'GOLD'`);
    await pool.query(`UPDATE missions SET reward_currency = 'SILVER', reward_amount = 1000 WHERE code = 'login_streak_30' AND reward_currency = 'GOLD'`);

    // В продаже остались два ЖК, а миссия просила «во всех 3» — выполнить её стало
    // невозможно. Теперь это сделки (не брони) в 2 разных ЖК, чтобы не повторять
    // «Мультипроект». Прогресс пересчитываем сразу: иначе старое число броней
    // засчиталось бы как продажи при следующем входе.
    const allProjectsFix = await pool.query(
      `UPDATE missions SET description = 'Продайте квартиры в 2 разных ЖК', target_count = 2
       WHERE code = 'all_projects' AND target_count = 3 RETURNING id`
    );
    if (allProjectsFix.rows.length > 0) {
      await pool.query(
        `UPDATE user_missions um SET progress = (
           SELECT count(DISTINCT b.project_id) FROM bookings b
           WHERE b.user_id = um.user_id AND b.stage = 'COMPLETE'
         )
         WHERE um.mission_id = $1 AND NOT um.completed`,
        [allProjectsFix.rows[0].id]
      );
      console.log('🎯 Миссия all_projects: 2 ЖК, считаются сделки');
    }

    // Партнёр начинает с нуля серебра и золота. «Визитка заполнена» платила серебро
    // за саму регистрацию, ещё до одобрения заявки. Миссию убираем, выданное за неё
    // забираем (не уводя баланс в минус). После удаления миссии шаг больше не сработает.
    await withTransaction(async (client) => {
      const pc = (await client.query("SELECT id, reward_amount FROM missions WHERE code = 'profile_complete' FOR UPDATE")).rows[0];
      if (!pc) return;
      const revoked = await client.query(
        `UPDATE users u SET balance = GREATEST(COALESCE(u.balance, 0) - $2, 0)
         FROM user_missions um
         WHERE um.user_id = u.id AND um.mission_id = $1 AND um.rewarded`,
        [pc.id, pc.reward_amount || 0]
      );
      await client.query('DELETE FROM user_missions WHERE mission_id = $1', [pc.id]);
      await client.query('DELETE FROM missions WHERE id = $1', [pc.id]);
      console.log(`🎯 Миссия profile_complete убрана, серебро списано у ${revoked.rowCount} польз.`);
    });

    // Ипотечные программы на октябрь 2026 (Астрахань, новостройки). С 1.10.2026
    // семейная ипотека зависит от числа детей, единой ставки 6% больше нет.
    // Разово: старые программы выключаем (история не теряется), новые заводим.
    // Дальше ставки ведёт админ; повторно миграция не сработает — отметка в app_settings.
    const MORTGAGE_UPDATE_KEY = 'mortgage_programs_2026_10_astrakhan';
    const mortgageDone = await pool.query('SELECT 1 FROM app_settings WHERE key = $1', [MORTGAGE_UPDATE_KEY]);
    if (mortgageDone.rows.length === 0) {
      await withTransaction(async (client) => {
        await client.query('UPDATE mortgage_programs SET is_active = FALSE WHERE is_active = TRUE');
        await client.query(`INSERT INTO mortgage_programs (name, rate, min_payment, max_term, description) VALUES
          ('Семейная, 1 ребёнок',  10, 20, 30, 'Ребёнок до 7 лет. Кредит до 6 млн ₽, льготная ставка первые 15 лет'),
          ('Семейная, 2 детей',     8, 20, 30, 'Младший ребёнок до 7 лет. Кредит до 8 млн ₽, льготная ставка первые 15 лет'),
          ('Семейная, 3 детей',     6, 20, 30, 'Младший ребёнок до 7 лет. Кредит до 10 млн ₽, льготная ставка первые 15 лет'),
          ('Семейная, 4 детей',     4, 20, 30, 'Младший ребёнок до 7 лет. Кредит до 10 млн ₽, льготная ставка первые 15 лет'),
          ('Семейная, 5+ детей',    2, 20, 30, 'Младший ребёнок до 7 лет. Кредит до 10 млн ₽, льготная ставка первые 15 лет'),
          ('IT-ипотека',            6, 20, 30, 'Сотрудник аккредитованной IT-компании, доход от 90 тыс. ₽. Кредит до 9 млн ₽'),
          ('Рыночная',             21, 20, 30, 'Без господдержки. Средняя ставка по новостройкам, октябрь 2026')`);
        await client.query(
          `INSERT INTO app_settings (key, value) VALUES ($1, $2)
           ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()`,
          [MORTGAGE_UPDATE_KEY, new Date().toISOString()]
        );
      });
      console.log('🏦 Ипотечные программы обновлены на октябрь 2026');
    }
    const demoTelegramIds = [999000001, 999000002];
    if (process.env.SEED_DEMO_DATA !== 'true') {
      await withTransaction(async (client) => {
        const demoUsersRes = await client.query('SELECT id FROM users WHERE telegram_id = ANY($1::bigint[])', [demoTelegramIds]);
        const demoUserIds = demoUsersRes.rows.map(r => r.id);
        await client.query("DELETE FROM bookings WHERE unit_id LIKE 'test-%' OR user_id = ANY($1::int[])", [demoUserIds]);
        if (demoUserIds.length > 0) {
          await client.query('DELETE FROM user_missions WHERE user_id = ANY($1::int[])', [demoUserIds]);
          await client.query('DELETE FROM quest_completions WHERE user_id = ANY($1::int[])', [demoUserIds]);
          await client.query('DELETE FROM orders WHERE user_id = ANY($1::int[])', [demoUserIds]);
          await client.query('DELETE FROM event_registrations WHERE user_id = ANY($1::int[])', [demoUserIds]);
          await client.query('DELETE FROM users WHERE id = ANY($1::int[])', [demoUserIds]);
        }
        if (demoUserIds.length > 0) console.log(`🧹 Removed ${demoUserIds.length} demo users`);
      });
    }

    // Тестовые риелторы для презентации
    if (process.env.SEED_DEMO_DATA === 'true') {
      const testRealtors = [
        { tgId: 999000001, firstName: 'Арман', lastName: 'Бисенов', company: 'АН Лидер', deals: 14, bookings: [
          { project: 'mnh', count: 10 }, { project: 'bbk', count: 4 }
        ]},
        { tgId: 999000002, firstName: 'Вагон', lastName: 'Продажев', company: 'АН Триумф', deals: 14, bookings: [
          { project: 'bbk', count: 5 }, { project: 'mnh', count: 9 }
        ]},
      ];
      for (const r of testRealtors) {
        const exists = await pool.query('SELECT id FROM users WHERE telegram_id = $1', [r.tgId]);
        if (exists.rows.length === 0) {
          const uRes = await pool.query(
            `INSERT INTO users (telegram_id, first_name, last_name, company, company_type, phone, is_registered, approval_status, balance, gold_balance, xp_points, deals_closed)
             VALUES ($1, $2, $3, $4, 'agency', '+70000000000', TRUE, 'approved', 500, $5, $6, $5)
             RETURNING id`,
            [r.tgId, r.firstName, r.lastName, r.company, r.deals, r.deals * 100]
          );
          const userId = uRes.rows[0].id;
          for (const b of r.bookings) {
            for (let i = 0; i < b.count; i++) {
              await pool.query(
                `INSERT INTO bookings (user_id, unit_id, project_id, stage, user_name, user_company, created_at)
                 VALUES ($1, $2, $3, 'COMPLETE', $4, $5, NOW() - interval '1 day' * $6)`,
                [userId, `test-${r.tgId}-${b.project}-${i}`, b.project, `${r.firstName} ${r.lastName}`, r.company, Math.floor(Math.random() * 90)]
              );
            }
          }
        }
      }
    }

  } catch (err) { console.error('❌ DB Error:', err); }
};

// =============================================
// XML SYNC
// =============================================
// Извлечь изображение из Avito-формата (<Image url="..."/> или <Image>url</Image>)
function extractAvitoImage(item) {
  const imgBlock = item.Images?.[0]?.Image || item.images?.[0]?.image || [];
  for (const img of imgBlock) {
    if (typeof img === 'string' && img.startsWith('http')) return img;
    if (img?.$?.url) return img.$.url;
    if (img?._ && typeof img._ === 'string') return img._;
  }
  // Также проверим <PlanImages>, <PlanImage> — Profitbase может добавлять отдельно
  const planBlock = item.PlanImages?.[0]?.PlanImage || item.PlanImages?.[0]?.Image || [];
  for (const img of planBlock) {
    if (typeof img === 'string' && img.startsWith('http')) return img;
    if (img?.$?.url) return img.$.url;
  }
  return '';
}

// Извлечь номер квартиры из Avito-объявления
function extractAvitoNumber(item) {
  // Прямые теги номера квартиры (Profitbase может добавлять)
  const candidates = [
    item.FlatNumber?.[0], item.flatNumber?.[0], item['flat-number']?.[0],
    item.Apartment?.[0], item.apartment?.[0], item.ApartmentNumber?.[0],
    item.ObjectNumber?.[0], item.Number?.[0], item.RoomNumber?.[0],
  ];
  for (const c of candidates) {
    if (c && c !== '0' && c !== '') return String(c);
  }
  // Попробовать извлечь из Address: "..., кв. 42" или "..., кв 42"
  const addr = item.Address?.[0] || '';
  const kvMatch = addr.match(/кв\.?\s*(\d+)/i);
  if (kvMatch) return kvMatch[1];
  return null; // вернём null — номер будет назначен автоматически
}

// Универсальный поиск тега — ищет в item по нескольким вариантам имён
function findTag(item, ...names) {
  for (const name of names) {
    const val = item[name]?.[0];
    if (val !== undefined && val !== null && val !== '') return val;
  }
  return null;
}

const projectSyncLocks = new Map();
// Квартиры, по которым админу уже сообщили о конфликте «продано, но забронировано».
// Живёт в памяти: после рестарта напомнит один раз — это не страшно.
const reportedSoldWhileBooked = new Set();
// Проекты, по которым уже отправлен алерт об «усохшем» фиде (сброс при успешном синке)
const reportedShrunkenFeed = new Set();
const FEED_DEBUG_LOGS = process.env.FEED_DEBUG_LOGS === 'true';
const FEED_PREBOOKING_TTL_SECONDS_RAW = parseInt(process.env.FEED_PREBOOKING_TTL_SECONDS || '120', 10);
const FEED_PREBOOKING_TTL_MS = Math.max(0, Number.isFinite(FEED_PREBOOKING_TTL_SECONDS_RAW) ? FEED_PREBOOKING_TTL_SECONDS_RAW : 120) * 1000;

function feedDebugLog(...args) {
  if (FEED_DEBUG_LOGS) console.log(...args);
}

function safeFeedLabel(url) {
  try {
    const u = new URL(url);
    return `${u.hostname}${u.pathname.split('/').slice(0, 3).join('/')}`;
  } catch {
    return 'feed';
  }
}

async function insertUnitRows(client, rows) {
  const chunkSize = 200;
  for (let start = 0; start < rows.length; start += chunkSize) {
    const chunk = rows.slice(start, start + chunkSize);
    const values = [];
    const placeholders = chunk.map((row, rowIndex) => {
      const base = rowIndex * 10;
      values.push(row.id, row.projectId, row.floor, row.number, row.rooms, row.area, row.price, row.status, row.planUrl, row.section);
      return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10})`;
    });

    await client.query(
      `INSERT INTO units (id, project_id, floor, number, rooms, area, price, status, plan_image_url, section)
       VALUES ${placeholders.join(',')}
       ON CONFLICT (id) DO UPDATE SET
         floor = EXCLUDED.floor,
         number = EXCLUDED.number,
         rooms = EXCLUDED.rooms,
         area = EXCLUDED.area,
         price = EXCLUDED.price,
         status = EXCLUDED.status,
         plan_image_url = EXCLUDED.plan_image_url,
         section = EXCLUDED.section,
         updated_at = NOW()`,
      values
    );
  }
}

async function syncProjectWithXml(projectId, url, options = {}) {
  const key = String(projectId);
  const existing = projectSyncLocks.get(key);
  if (existing) {
    if (options.skipIfRunning) {
      console.log(`⏭️ Sync ${key} skipped: already running`);
      return { skipped: true, reason: 'already_running', savedCount: 0 };
    }
    console.log(`⏳ Sync ${key} already running; waiting (${options.reason || 'manual'})`);
    return existing;
  }

  const task = syncProjectWithXmlUnsafe(projectId, url, options)
    .finally(() => projectSyncLocks.delete(key));
  projectSyncLocks.set(key, task);
  return task;
}

// Отметить, что фид проверен: время нужно, чтобы бронирование не дёргало фид
// на каждый клик (см. FEED_PREBOOKING_TTL_MS), даже когда данные не менялись.
async function markFeedChecked(projectId) {
  await pool.query('UPDATE projects SET feed_synced_at = NOW() WHERE id = $1', [projectId])
    .catch(e => console.warn('feed_synced_at update failed:', e.message));
}

async function syncProjectWithXmlUnsafe(projectId, url, options = {}) {
  // force=true — полный пересбор независимо от валидаторов (кнопка «Пересинхронизировать»)
  const force = options.force === true;
  const ownership = await pool.query('SELECT local_inventory FROM projects WHERE id = $1', [projectId]);
  if (ownership.rows[0]?.local_inventory) return { skipped: true, reason: 'local_inventory', savedCount: 0 };
  console.log(`🔄 Syncing ${projectId} from ${safeFeedLabel(url)}${force ? ' (force)' : ''}`);

  // Валидаторы прошлой загрузки: ETag/Last-Modified — чтобы сервер застройщика
  // мог ответить «304 не изменилось» вместо двух мегабайт XML; hash — чтобы не
  // переразбирать и не переписывать 600+ строк, если содержимое то же самое.
  let cached = {};
  if (!force) {
    const c = await pool.query(
      'SELECT feed_etag, feed_last_modified, feed_hash, (SELECT count(*) FROM units WHERE project_id = $1)::int AS unit_count FROM projects WHERE id = $1',
      [projectId]
    ).catch(() => null);
    cached = c?.rows[0] || {};
  }

  // Без таймаута зависший сервер застройщика держал запрос до системного TCP-таймаута,
  // а вместе с ним — кнопку «Забронировать» у риелтора.
  let response;
  try {
    const headers = {};
    // Условные заголовки шлём только если в базе уже есть данные: иначе «не изменилось»
    // оставило бы шахматку пустой навсегда.
    if (!force && cached.unit_count > 0) {
      if (cached.feed_etag) headers['If-None-Match'] = cached.feed_etag;
      if (cached.feed_last_modified) headers['If-Modified-Since'] = cached.feed_last_modified;
    }
    response = await fetch(url, { headers, signal: AbortSignal.timeout(FEED_FETCH_TIMEOUT_MS) });
  } catch (e) {
    if (e.name === 'TimeoutError' || e.name === 'AbortError') {
      throw new Error(`Feed timeout after ${FEED_FETCH_TIMEOUT_MS}ms`);
    }
    throw e;
  }

  // 304: застройщик подтвердил, что фид не менялся — не скачали ни байта полезной нагрузки
  if (response.status === 304) {
    await markFeedChecked(projectId);
    console.log(`⏭️ ${projectId}: фид не изменился (304), синк пропущен`);
    return { skipped: true, reason: 'not_modified', savedCount: cached.unit_count || 0 };
  }
  if (!response.ok) throw new Error(`Feed HTTP ${response.status}`);
  const xmlText = await response.text();
  const xmlSize = xmlText.length;

  // Фид скачан, но содержимое идентично прошлому — самый частый случай при
  // частой синхронизации. Пропускаем разбор XML и перезапись таблицы квартир:
  // именно это раньше съедало процессор и память каждые несколько минут.
  const feedHash = crypto.createHash('sha256').update(xmlText).digest('hex');
  if (!force && cached.feed_hash === feedHash && cached.unit_count > 0) {
    await markFeedChecked(projectId);
    console.log(`⏭️ ${projectId}: содержимое фида не изменилось (hash), разбор пропущен (${(xmlSize / 1024).toFixed(0)} КБ)`);
    return { skipped: true, reason: 'unchanged', savedCount: cached.unit_count };
  }
  const parser = new xml2js.Parser({ explicitArray: true, trim: true });
  const result = await parser.parseStringPromise(xmlText);

  // Диагностика — вернём вместе с count
  const diag = { format: 'unknown', xmlSize, rawCount: 0, savedCount: 0, noFloorCount: 0, firstItemKeys: [], sampleUnit: null };

  // Auto-detect: пробуем ВСЕ возможные корневые структуры
  let rawItems = [];
  const rootKeys = Object.keys(result || {});
  if (result?.['realty-feed']?.offer) {
    rawItems = result['realty-feed'].offer;
    // Detect Profitbase XML vs standard Yandex
    const feedType = result['realty-feed'].$?.type || '';
    diag.format = feedType === 'profitbase_xml' ? 'profitbase_xml' : 'yandex';
  } else if (result?.Ads?.Ad) {
    rawItems = result.Ads.Ad; diag.format = 'avito';
  } else if (result?.ads?.ad) {
    rawItems = result.ads.ad; diag.format = 'avito-lower';
  } else if (result?.feed?.offer) {
    rawItems = result.feed.offer; diag.format = 'cian';
  } else {
    // Последняя попытка: берём первый массив в любом корне
    for (const key of rootKeys) {
      const sub = result[key];
      if (sub && typeof sub === 'object') {
        for (const subKey of Object.keys(sub)) {
          if (Array.isArray(sub[subKey]) && sub[subKey].length > 0 && typeof sub[subKey][0] === 'object') {
            rawItems = sub[subKey];
            diag.format = `auto:${key}.${subKey}`;
            break;
          }
        }
      }
      if (rawItems.length) break;
    }
  }

  diag.rawCount = rawItems.length;
  if (!rawItems.length) {
    diag.rootKeys = rootKeys;
    // Вложенные ключи для диагностики
    diag.subKeys = {};
    for (const k of rootKeys) {
      if (result[k] && typeof result[k] === 'object') diag.subKeys[k] = Object.keys(result[k]);
    }
    console.warn(`⚠️ 0 items. Root: ${rootKeys}`, diag.subKeys);
    return diag;
  }

  const firstItem = rawItems[0];
  diag.firstItemKeys = Object.keys(firstItem);
  feedDebugLog(`📋 Format: ${diag.format}, items: ${rawItems.length}, keys: ${diag.firstItemKeys.join(', ')}`);
  feedDebugLog(`🔍 Sample: ${JSON.stringify(firstItem).slice(0, 1000)}`);

  // Извлечь этаж здания из Avito <Floors>
  let buildingFloors = 0;

  // Normalize
  const units = rawItems.map((item, idx) => {
    // Этаж — ищем во всех вариантах
    const floorRaw = findTag(item, 'floor', 'Floor', 'Этаж', 'this_floor', 'floor_number');
    const floor = parseInt(floorRaw || '0') || 0;

    // Общее кол-во этажей здания (прямой тег + вложенный <house><floors-total>)
    let totalFloors = parseInt(findTag(item, 'Floors', 'floors', 'floors-total', 'total_floors', 'building_floors') || '0') || 0;
    if (!totalFloors && item.house?.[0]?.['floors-total']?.[0]) {
      totalFloors = parseInt(item.house[0]['floors-total'][0]) || 0;
    }
    if (totalFloors > buildingFloors) buildingFloors = totalFloors;

    // ID — Profitbase XML uses internal-id attribute on <offer>
    const id = item.$?.['internal-id'] || findTag(item, 'Id', 'id', 'ID') || `unit-${idx}`;

    // Номер квартиры — Profitbase: <number>, Yandex: <flat-number>, Avito: extractAvitoNumber
    const number = findTag(item, 'number', 'flat-number', 'apartment', 'flat_number', 'object_number')
      || extractAvitoNumber(item)
      || (item.location?.[0]?.apartment?.[0])
      || null;

    // Секция / подъезд — Profitbase: <building-section>
    const section = findTag(item, 'building-section', 'section', 'Section', 'building_section') || null;

    // Комнаты
    const roomsRaw = (findTag(item, 'rooms', 'Rooms', 'room_count') || '').toString();
    let rooms = parseInt(roomsRaw.replace(/\D/g, '') || '0');
    if (roomsRaw.toLowerCase().includes('студ') || findTag(item, 'studio', 'is-studio', 'IsStudio') === '1') rooms = 0;

    // Площадь — Profitbase/Yandex: <area><value>, Avito: <Square>
    const areaTag = item.area?.[0];
    const area = parseFloat(
      findTag(item, 'Square', 'square', 'TotalArea', 'total_area')
      || (typeof areaTag === 'object' ? areaTag?.value?.[0] : areaTag)
      || '0'
    );

    // Цена — Profitbase/Yandex: <price><value>, Avito: <Price>
    const priceTag = item.price?.[0];
    const price = parseFloat(
      (findTag(item, 'Price', 'price_value') || (typeof priceTag === 'object' ? priceTag?.value?.[0] : priceTag) || '0')
      .toString().replace(/[\s\u00a0,]/g, '')
    );

    // Изображение — Profitbase XML: <image type="plan">URL</image>
    let planUrl = '';
    const imageNodes = item.image || [];
    // 1. Profitbase: ищем <image type="plan">
    for (const img of imageNodes) {
      if (img?.$?.type === 'plan' && img._) { planUrl = img._; break; }
    }
    // 2. Любой <image> с URL
    if (!planUrl) {
      for (const img of imageNodes) {
        if (img?._ && String(img._).startsWith('http')) { planUrl = img._; break; }
        if (typeof img === 'string' && img.startsWith('http')) { planUrl = img; break; }
      }
    }
    // 3. Avito/другие форматы
    if (!planUrl) planUrl = extractAvitoImage(item)
      || findTag(item, 'planning-image', 'plan-image', 'plan_image', 'PlanImage')
      || findTag(item, 'photo')
      || '';

    // Статус — Profitbase: <status_id> (1=в продаже, 2=продана, 3=забронирована)
    const statusId = findTag(item, 'status_id', 'status-id');
    const statusParts = [
      findTag(item, 'status', 'Status', 'status-humanized'),
      findTag(item, 'AdStatus', 'deal-status', 'sales-status'),
      findTag(item, 'Description', 'description')
    ].filter(Boolean);
    const statusRaw = statusParts.map(s => typeof s === 'object' ? JSON.stringify(s) : s).join(' ').toLowerCase();

    return { id: String(id), floor, number, rooms, area, price, planUrl, statusId, statusRaw, section };
  });

  // Логируем первые 5 юнитов с полной статус-информацией
  units.slice(0, 5).forEach((u, i) => feedDebugLog(`🏠 [${i}]: fl=${u.floor} sec=${u.section} num=${u.number} rm=${u.rooms} area=${u.area} price=${u.price} statusId="${u.statusId}" statusRaw="${u.statusRaw}" img=${u.planUrl ? '✅' : '❌'}`));

  // Статистика по status_id из фида
  const feedStatusMap = {};
  for (const u of units) {
    const key = `sid=${u.statusId}|raw=${u.statusRaw.slice(0, 40)}`;
    feedStatusMap[key] = (feedStatusMap[key] || 0) + 1;
  }
  feedDebugLog('📊 Feed status distribution:', JSON.stringify(feedStatusMap));

  let maxFloor = buildingFloors || 1;
  const floorCounts = {};
  const floorCounters = {};
  const unitRowsById = new Map();

  // Сохраняем unit_id с активными бронями ДО удаления
  const bookedRes = await pool.query(
    "SELECT unit_id, COALESCE(stage, 'INIT') AS stage FROM bookings WHERE project_id = $1 AND COALESCE(stage, 'INIT') != 'CANCELLED'",
    [projectId]
  );
  const bookedUnitIds = new Set(bookedRes.rows.map(r => r.unit_id));
  // Брони «в работе» — без подтверждённых сделок. Если сделка подтверждена (COMPLETE),
  // продажа у застройщика — ожидаемый итог, а не конфликт.
  const openBookedUnitIds = new Set(
    bookedRes.rows.filter(r => !CONFLICT_IGNORED_STAGES.includes(r.stage)).map(r => r.unit_id)
  );
  // Квартиры, которые застройщик продал, пока у нас на них висит активная бронь
  const soldWhileBooked = [];
  // Все забронированные у нас квартиры, которые застройщик продал (включая подтверждённые сделки):
  // им нельзя возвращать статус BOOKED
  const soldBookedIds = [];
  if (bookedUnitIds.size > 0) {
    console.log(`🔒 Preserving ${bookedUnitIds.size} booked units during sync`);
  }

  for (const u of units) {
    // Если этаж не определён — ставим 1, НЕ пропускаем
    const floor = u.floor > 0 ? u.floor : 1;
    if (u.floor < 1) diag.noFloorCount++;
    if (floor > maxFloor) maxFloor = floor;
    if (!floorCounts[floor]) floorCounts[floor] = 0;
    floorCounts[floor]++;
    if (!floorCounters[floor]) floorCounters[floor] = 0;
    floorCounters[floor]++;

    const unitNumber = u.number || String(floor * 100 + floorCounters[floor]);

    // === СТАТУС: многоуровневая логика ===
    let status = 'FREE';
    const sid = u.statusId ? parseInt(u.statusId) : null;
    const s = u.statusRaw;

    // 1. Profitbase status_id (стандарт: 1=свободно, 2=продано, 3=забронировано)
    if (sid === 2 || sid === 4 || sid === 5) {
      status = 'SOLD';
    } else if (sid === 3) {
      status = 'BOOKED';
    }

    // 2. Текстовый парсинг — дополняет или перекрывает status_id
    // (потому что status_id может быть кастомным, а текст — точнее)
    if (status === 'FREE' && s) {
      if (s.includes('sold') || s.includes('продан') || s.includes('busy') || s.includes('занят') || s.includes('реализован') || s.includes('не для продажи') || s.includes('снят')) {
        status = 'SOLD';
      } else if (s.includes('book') || s.includes('reserv') || s.includes('бронь') || s.includes('забронир') || s.includes('резерв')) {
        status = 'BOOKED';
      }
    }

    // 3. Наша активная бронь перекрывает фид — но НЕ продажу.
    // Если застройщик продал квартиру мимо приложения, показывать её как
    // «забронирована» опасно: риелтор продолжит вести мёртвую сделку.
    // Продажа всегда сильнее, а сама бронь при этом не трогается — с ней
    // разбирается админ.
    if (bookedUnitIds.has(u.id)) {
      if (status === 'SOLD') {
        soldBookedIds.push(u.id);
        if (openBookedUnitIds.has(u.id)) soldWhileBooked.push(u.id);
      } else {
        status = 'BOOKED';
      }
    }

    unitRowsById.set(u.id, {
      id: u.id,
      projectId,
      floor,
      number: unitNumber,
      rooms: u.rooms,
      area: u.area,
      price: u.price,
      status,
      planUrl: u.planUrl,
      section: u.section,
    });
  }

  const unitRows = [...unitRowsById.values()];
  const maxUnitsOnFloor = Math.max(...Object.values(floorCounts).map(Number), 1);
  let savedStatuses = {};

  // Защита от «усохшего» фида: сбой на стороне застройщика (пустой ответ,
  // обрезанный XML) не должен стирать шахматку. Если фид вернул сильно меньше
  // квартир, чем есть в базе, — не трогаем данные, поднимаем алерт.
  // Отключение: FEED_SHRINK_GUARD=off (например, при реальном выводе корпуса из продажи).
  if (process.env.FEED_SHRINK_GUARD !== 'off') {
    const currentCountRes = await pool.query('SELECT count(*)::int AS c FROM units WHERE project_id = $1', [projectId]);
    const currentCount = currentCountRes.rows[0]?.c || 0;
    const guardMin = Math.max(1, parseInt(process.env.FEED_SHRINK_GUARD_MIN || '10', 10) || 10);
    const guardRatio = Math.min(1, Math.max(0, parseFloat(process.env.FEED_SHRINK_GUARD_RATIO || '0.5') || 0.5));
    if (currentCount >= guardMin && unitRows.length < currentCount * guardRatio) {
      if (!reportedShrunkenFeed.has(projectId)) {
        reportedShrunkenFeed.add(projectId);
        notifyAdmin(
          `🛑 <b>Фид подозрительно уменьшился</b>\n\nПроект ${projectId}: в базе ${currentCount} квартир, фид вернул ${unitRows.length}.\nСинхронизация остановлена, данные не тронуты.\n\nЕсли уменьшение реально (корпус выведен из продажи) — запустите ресинк с выключенной защитой (FEED_SHRINK_GUARD=off) или дождитесь восстановления фида.`
        ).catch(() => {});
      }
      throw new Error(`Feed shrink guard: feed has ${unitRows.length} units, DB has ${currentCount} — sync aborted`);
    }
  }
  reportedShrunkenFeed.delete(projectId);

  const imported = await withTransaction(async (client) => {
    const ownership = await client.query('SELECT local_inventory FROM projects WHERE id = $1 FOR UPDATE', [projectId]);
    if (!ownership.rowCount || ownership.rows[0].local_inventory) return false;
    // Квартиры с активной бронью не удаляем, даже если они пропали из фида:
    // иначе бронь осталась бы ссылаться в пустоту и риелтор увидел бы «кв. undefined».
    // Такая квартира просто сохраняет последние известные данные.
    const bookedIds = [...bookedUnitIds];
    if (bookedIds.length > 0) {
      await client.query('DELETE FROM units WHERE project_id = $1 AND NOT (id = ANY($2::text[]))', [projectId, bookedIds]);
    } else {
      await client.query('DELETE FROM units WHERE project_id = $1', [projectId]);
    }
    if (unitRows.length > 0) await insertUnitRows(client, unitRows);
    // Страховка: всё забронированное у нас помечаем BOOKED ещё раз, уже в базе.
    // Кроме проданного застройщиком — там правда важнее нашей брони.
    await client.query(
      `UPDATE units SET status = 'BOOKED', updated_at = NOW()
       WHERE project_id = $1
         AND NOT (id = ANY($2::text[]))
         AND id IN (
           SELECT DISTINCT unit_id FROM bookings
           WHERE project_id = $1 AND COALESCE(stage, 'INIT') != 'CANCELLED'
         )`,
      [projectId, soldBookedIds]
    );
    // Вместе с данными сохраняем валидаторы: следующий цикл сможет обойтись
    // ответом «304» или сравнением хеша вместо полного пересбора.
    await client.query(
      `UPDATE projects SET floors = $1, units_per_floor = $2, feed_url = $3, feed_synced_at = NOW(),
              feed_etag = $5, feed_last_modified = $6, feed_hash = $7
       WHERE id = $4`,
      [maxFloor, maxUnitsOnFloor, url, projectId,
       response.headers.get('etag') || null,
       response.headers.get('last-modified') || null,
       feedHash]
    );

    // Подсчёт сохранённых статусов из БД (после парсинга)
    const savedRes = await client.query('SELECT status, count(*) as c FROM units WHERE project_id = $1 GROUP BY status', [projectId]);
    savedStatuses = {};
    for (const r of savedRes.rows) savedStatuses[r.status] = parseInt(r.c);
    return true;
  });
  if (!imported) return { skipped: true, reason: 'local_inventory', savedCount: 0 };

  // Конфликт: у нас активная бронь, а застройщик уже продал квартиру.
  // Сообщаем админу один раз на квартиру — синхронизация идёт каждые 5 минут,
  // и повторные уведомления превратились бы в спам.
  const newConflicts = soldWhileBooked.filter(id => !reportedSoldWhileBooked.has(id));
  if (newConflicts.length > 0) {
    // Детали брони — чтобы админ понял, чья квартира, не залезая в базу
    let detailsByUnit = new Map();
    try {
      const det = await pool.query(`
        SELECT DISTINCT ON (b.unit_id) b.id, b.unit_id, b.stage, b.created_at, b.buyer_name, b.buyer_phone,
               b.amocrm_lead_id, b.user_name, b.user_phone, b.user_company,
               u.first_name, u.last_name, u.phone, u.company,
               un.number AS unit_number, un.floor AS unit_floor, un.area AS unit_area,
               p.name AS project_name
        FROM bookings b
        LEFT JOIN users u ON u.id = b.user_id
        LEFT JOIN units un ON un.id = b.unit_id
        LEFT JOIN projects p ON p.id = b.project_id
        WHERE b.project_id = $1 AND b.unit_id = ANY($2::text[])
          AND NOT (COALESCE(b.stage, 'INIT') = ANY($3::text[]))
        ORDER BY b.unit_id, b.created_at DESC
      `, [projectId, newConflicts, CONFLICT_IGNORED_STAGES]);
      detailsByUnit = new Map(det.rows.map(r => [r.unit_id, r]));
    } catch (e) {
      console.error('Booking conflict details failed:', e.message);
    }
    for (const unitId of newConflicts) {
      reportedSoldWhileBooked.add(unitId);
      console.warn(`⚠️ Продано в фиде, но забронировано у нас: unit=${unitId}, project=${projectId}`);
      notifyAdmin(formatBookingConflictAlert({ unitId, projectId, row: detailsByUnit.get(unitId) })).catch(() => {});
    }
  }

  // Секции
  const sections = [...new Set(units.map(u => u.section).filter(Boolean))];

  diag.savedCount = unitRows.length;
  diag.sampleUnit = units[0] || null;
  diag.floors = maxFloor;
  diag.maxPerFloor = maxUnitsOnFloor;
  diag.sections = sections;
  diag.feedStatusMap = feedStatusMap;
  diag.savedStatuses = savedStatuses;
  console.log(`✅ Synced ${unitRows.length}/${rawItems.length} for ${projectId} (${diag.format}, ${maxFloor} fl, ${maxUnitsOnFloor}/fl, sections=${sections.join(',')}, statuses=${JSON.stringify(savedStatuses)}, noFloor=${diag.noFloorCount})`);
  return diag;
}

async function refreshProjectFeed(projectId, options = {}) {
  const project = (await pool.query('SELECT id, feed_url FROM projects WHERE id = $1', [projectId])).rows[0];
  if (!project) return { ok: false, status: 404, msg: 'Project not found' };
  if (!project.feed_url) return { ok: true, skipped: true, reason: 'no_feed_url' };
  try {
    const diag = await syncProjectWithXml(project.id, project.feed_url, options);
    return { ok: true, diag };
  } catch (e) {
    console.error(`Feed refresh failed for ${project.id}:`, e.message);
    return { ok: false, status: 503, msg: 'Не удалось обновить данные по фиду. Попробуйте через минуту.' };
  }
}

async function refreshFeedBeforeBooking(unitId, fallbackProjectId) {
  const unitRes = await pool.query('SELECT project_id FROM units WHERE id = $1', [unitId]);
  const projectId = unitRes.rows[0]?.project_id || fallbackProjectId;
  if (!projectId) return { ok: false, status: 404, msg: 'Квартира не найдена' };

  if (FEED_PREBOOKING_TTL_MS > 0) {
    const projectRes = await pool.query(
      'SELECT EXTRACT(EPOCH FROM (NOW() - feed_synced_at)) * 1000 AS feed_age_ms FROM projects WHERE id = $1',
      [projectId]
    );
    const ageMs = projectRes.rows[0]?.feed_age_ms === null || projectRes.rows[0]?.feed_age_ms === undefined
      ? Number.POSITIVE_INFINITY
      : Number(projectRes.rows[0].feed_age_ms);
    if (ageMs >= 0 && ageMs < FEED_PREBOOKING_TTL_MS) {
      return { ok: true, skipped: true, reason: 'fresh_feed', ageMs };
    }
  }

  return refreshProjectFeed(projectId, { reason: 'pre-booking' });
}

function formatBookingDeadline(expiresAt) {
  try {
    return new Date(expiresAt).toLocaleString('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      year: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'Europe/Samara',
    });
  } catch {
    return String(expiresAt || '');
  }
}

function bookingLabel(row) {
  const project = row.project_name || row.project_id || 'проект';
  const number = row.unit_number ? `кв. ${row.unit_number}` : `unit ${row.unit_id}`;
  return `${number}, ${project}`;
}

async function processBookingReminderWindow(label, flagColumn, minHours, maxHours) {
  const allowedFlags = new Set(['reminder_12h_sent', 'reminder_6h_sent']);
  if (!allowedFlags.has(flagColumn)) return [];

  const due = await withTransaction(async (client) => {
    const result = await client.query(`
      SELECT b.id, b.unit_id, b.project_id, b.expires_at, b.user_id, b.stage,
             u.telegram_id, u.max_id, u.platform, u.first_name,
             un.number AS unit_number, p.name AS project_name
      FROM bookings b
      JOIN users u ON u.id = b.user_id
      LEFT JOIN units un ON un.id = b.unit_id
      LEFT JOIN projects p ON p.id = b.project_id
      WHERE b.expires_at IS NOT NULL
        AND b.${flagColumn} IS NOT TRUE
        AND COALESCE(b.stage, 'INIT') NOT IN ('CANCELLED', 'COMPLETE')
        AND b.expires_at > NOW() + ($1::int * INTERVAL '1 hour')
        AND b.expires_at <= NOW() + ($2::int * INTERVAL '1 hour')
      ORDER BY b.expires_at ASC
      FOR UPDATE OF b SKIP LOCKED
    `, [minHours, maxHours]);

    if (result.rows.length > 0) {
      await client.query(
        `UPDATE bookings SET ${flagColumn} = TRUE WHERE id = ANY($1::int[])`,
        [result.rows.map(r => r.id)]
      );
    }
    return result.rows;
  });

  for (const row of due) {
    // Совет должен соответствовать стадии: у того, кто уже отправил документы,
    // мяч не на его стороне, и просить «отправить документы» бессмысленно.
    const stage = row.stage || 'INIT';
    const advice = stage === 'DOCS_SENT'
      ? 'Документы отправлены и ждут подтверждения. Если сделка актуальна, поторопите менеджера — иначе квартира освободится.'
      : stage === 'PASSPORT_SENT'
        ? 'Паспорт получен. Загрузите документы для ипотеки, чтобы сделка двигалась дальше.'
        : 'Отправьте паспорт покупателя, иначе бронь снимется автоматически.';
    const text = `⏳ <b>Бронь скоро истечёт</b>\n\n${bookingLabel(row)}\nОсталось примерно ${label}.\nСрок до: ${formatBookingDeadline(row.expires_at)}.\n\n${advice}`;
    notifyUser(row, text, getAppOpenKeyboard()).catch(e => console.error('Booking reminder notify user error:', e.message));
    notifyAdmin(`⏳ Бронь скоро истечёт (${label})\n\n${bookingLabel(row)}\nРиелтор: ${row.first_name || row.user_id}\nСрок до: ${formatBookingDeadline(row.expires_at)}`, getAppOpenKeyboard())
      .catch(e => console.error('Booking reminder notify admin error:', e.message));
  }
  return due;
}

async function expireOverdueBookings() {
  const expired = await withTransaction(async (client) => {
    const result = await client.query(`
      SELECT b.id, b.unit_id, b.project_id, b.expires_at, b.user_id,
             u.telegram_id, u.max_id, u.platform, u.first_name,
             un.number AS unit_number, p.name AS project_name
      FROM bookings b
      JOIN users u ON u.id = b.user_id
      LEFT JOIN units un ON un.id = b.unit_id
      LEFT JOIN projects p ON p.id = b.project_id
      WHERE b.expires_at IS NOT NULL
        AND b.expires_at <= NOW()
        AND COALESCE(b.stage, 'INIT') NOT IN ('CANCELLED', 'COMPLETE')
      ORDER BY b.expires_at ASC
      FOR UPDATE OF b SKIP LOCKED
    `);
    if (result.rows.length === 0) return [];

    const bookingIds = result.rows.map(r => r.id);
    const unitIds = [...new Set(result.rows.map(r => r.unit_id).filter(Boolean))];
    await client.query(
      `UPDATE bookings
       SET stage = 'CANCELLED', expired_at = NOW(), cancel_reason = $2,
           sales_amo_release_pending = EXISTS (SELECT 1 FROM projects p WHERE p.id = bookings.project_id AND p.local_inventory)
       WHERE id = ANY($1::int[])`,
      // Причина считается от реального срока, а не хардкодом 'expired_3_days':
      // при смене BOOKING_HOLD_HOURS в аудите не останется вранья.
      [bookingIds, `expired_${BOOKING_HOLD_HOURS}h`]
    );
    if (unitIds.length > 0) {
      await client.query(
        `UPDATE units u
         SET status = 'FREE', updated_at = NOW()
         WHERE u.id = ANY($1::text[])
           -- Проданную застройщиком не освобождаем: иначе она всплывёт свободной
           AND u.status = 'BOOKED'
           AND NOT EXISTS (
             SELECT 1 FROM bookings b
             WHERE b.unit_id = u.id AND COALESCE(b.stage, 'INIT') NOT IN ('CANCELLED')
           )`,
        [unitIds]
      );
    }
    return result.rows;
  });

  for (const row of expired) {
    const text = `⌛ <b>Бронь истекла</b>\n\n${bookingLabel(row)} освобождена: по сделке ${BOOKING_HOLD_HOURS} часов не было движения.`;
    notifyUser(row, text, getAppOpenKeyboard()).catch(e => console.error('Booking expired notify user error:', e.message));
    notifyAdmin(`⌛ Бронь истекла и квартира освобождена\n\n${bookingLabel(row)}\nРиелтор: ${row.first_name || row.user_id}`, getAppOpenKeyboard())
      .catch(e => console.error('Booking expired notify admin error:', e.message));
  }
  if (expired.length > 0) {
    console.log(`⌛ Expired ${expired.length} overdue bookings`);
    releaseBookingsOutside(expired.map(r => r.id), `expired_${BOOKING_HOLD_HOURS}h`);
  }
  return expired;
}

async function processBookingDeadlines() {
  try {
    await expireOverdueBookings();
    await processBookingReminderWindow('12 часов', 'reminder_12h_sent', 6, 12);
    await processBookingReminderWindow('6 часов', 'reminder_6h_sent', 0, 6);
  } catch (e) {
    console.error('Booking deadlines cron error:', e);
  }
}

// Счётчик подряд идущих сбоев синка по проекту: одиночный таймаут фида — норма,
// а вот три сбоя подряд (15+ минут без обновления) — повод разбудить админа.
const feedFailureStreaks = new Map();
const FEED_ALERT_AFTER_FAILURES = Math.max(1, parseInt(process.env.FEED_ALERT_AFTER_FAILURES || '3', 10) || 3);
let lastXmlSyncAt = null;

// Раз в 15 минут вместо каждых 5: шахматка от этого не устаревает — перед
// бронированием фид обновляется принудительно, а это единственный момент,
// где расхождение критично. Настраивается через FEED_SYNC_CRON.
const FEED_SYNC_CRON = process.env.FEED_SYNC_CRON || '*/15 * * * *';
cron.schedule(FEED_SYNC_CRON, async () => {
  try {
    const res = await pool.query('SELECT id, feed_url FROM projects WHERE feed_url IS NOT NULL AND NOT local_inventory AND COALESCE(is_archived, FALSE) = FALSE');
    for (const project of res.rows) {
      if (!project.feed_url) continue;
      try {
        await syncProjectWithXml(project.id, project.feed_url, { reason: 'cron', skipIfRunning: true });
        feedFailureStreaks.delete(project.id);
        lastXmlSyncAt = new Date().toISOString();
      } catch (e) {
        const streak = (feedFailureStreaks.get(project.id) || 0) + 1;
        feedFailureStreaks.set(project.id, streak);
        console.error(`Cron sync failed for ${project.id} (${streak} подряд):`, e.message);
        // Алерт ровно один раз при достижении порога, не на каждый следующий сбой
        if (streak === FEED_ALERT_AFTER_FAILURES) {
          notifyAdmin(
            `🚨 <b>Фид не синхронизируется</b>\n\nПроект ${project.id}: ${streak} сбоя подряд (~${streak * 5} мин без обновления).\nПоследняя ошибка: ${e.message}\n\nШахматка показывает данные на момент последнего успешного синка.`
          ).catch(() => {});
        }
      }
    }
  } catch (e) { console.error('Cron Error:', e); }
});

cron.schedule(BOOKING_EXPIRY_CRON, processBookingDeadlines);

// Ретрай Profitbase: брони с паспортом, которые не удалось поставить в бронь у застройщика
cron.schedule('*/15 * * * *', async () => {
  if (!profitbase.enabled) return;
  try {
    const pending = await pool.query(`
      SELECT b.id FROM bookings b
      LEFT JOIN units un ON un.id = b.unit_id
      LEFT JOIN projects p ON p.id = b.project_id
      WHERE NOT COALESCE(p.local_inventory, FALSE) AND b.passport_sent = TRUE AND COALESCE(b.profitbase_reserved, FALSE) = FALSE
        AND COALESCE(b.stage, 'INIT') NOT IN ('CANCELLED', 'COMPLETE')
        AND COALESCE(un.status, '') != 'SOLD'
      ORDER BY b.id LIMIT 20`);
    for (const row of pending.rows) await reserveInProfitbase(row.id);
  } catch (e) { console.error('Profitbase retry cron error:', e.message); }
});

// Ретрай AmoCRM: лид создаётся при отправке паспорта, и если AmoCRM в тот момент
// лежал — раньше лид терялся навсегда. Теперь каждые 15 минут досоздаём лиды
// для сделок, у которых паспорт отправлен, а лида нет.
cron.schedule('*/15 * * * *', async () => {
  if (!process.env.AMOCRM_SUBDOMAIN || !process.env.AMOCRM_TOKEN) return;
  try {
    const pending = await pool.query(`
      SELECT b.* FROM bookings b
      WHERE b.amocrm_lead_id IS NULL
        AND COALESCE(b.stage, 'INIT') NOT IN ('CANCELLED', 'COMPLETE')
        AND (b.passport_sent = TRUE OR ($1::boolean AND NOT EXISTS (
          SELECT 1 FROM units un WHERE un.id = b.unit_id AND un.status = 'SOLD'
        )))
      ORDER BY b.created_at ASC
      LIMIT 10
    `, [isLeadOnBookingEnabled()]);
    for (const booking of pending.rows) {
      // Паспорта ещё нет — это предварительная бронь: лид без данных покупателя
      if (!booking.passport_sent) {
        const leadId = await createPreliminaryAmoLead(booking.id);
        if (leadId) console.log(`🔁 AmoCRM retry: предварительный лид ${leadId} для брони #${booking.id}`);
        continue;
      }
      const userRes = await pool.query('SELECT * FROM users WHERE id = $1', [booking.user_id]);
      const unitRes = await pool.query('SELECT * FROM units WHERE id = $1', [booking.unit_id]);
      const unit = unitRes.rows[0] || { project_id: booking.project_id };
      const leadId = await syncToAmoCRM(booking, userRes.rows[0] || {}, unit, { buyer: { name: booking.buyer_name, phone: booking.buyer_phone } });
      if (leadId) {
        await pool.query('UPDATE bookings SET amocrm_lead_id = $1, amocrm_synced = TRUE WHERE id = $2', [String(leadId), booking.id]);
        const noteText = `📋 Лид создан повторной синхронизацией (первая попытка не удалась)\n\n` +
          `🏠 Квартира: №${unit.number || '?'}, проект ${booking.project_id}\n` +
          `👤 Покупатель: ${booking.buyer_name || '—'}\n📞 Телефон покупателя: ${booking.buyer_phone || '—'}\n\n` +
          `📎 Паспорт и документы отправлены на email отдела продаж в момент загрузки.`;
        await attachNoteToAmoCRM(leadId, noteText, [], 'retry');
        console.log(`🔁 AmoCRM retry: лид ${leadId} создан для брони #${booking.id}`);
        logAudit(null, 'booking.amocrm_retry_success', 'booking', booking.id, { lead_id: String(leadId) });
      }
    }
  } catch (e) { console.error('AmoCRM retry cron error:', e.message); }
});

// Минимизация данных: брошенные входы без согласия не должны копиться годами.
//
// Удаление необратимо, поэтому правила намеренно узкие. Под чистку попадает только
// пустая оболочка: человек открыл приложение, не дошёл до формы и больше не вернулся.
// Всё, что хоть отдалённо похоже на живого партнёра, остаётся:
//   * заявка в любом статусе (approval_status <> 'none') — висящие заявки не трогаем;
//   * любые брони — там лежит amocrm_lead_id, и отдел продаж видит сделку в amoCRM;
//   * заказы, записи на события, выполненные квесты и миссии;
//   * заполненные телефон/компания/фамилия, ненулевые балансы, XP, сделки;
//   * выданный pwa_token — значит вход уже работал;
//   * админы.
//
// Отдельная защита от исторических данных: у пользователей, заведённых до появления
// колонки consent_pd, она равна FALSE просто потому, что её тогда не было. Поэтому
// чистка не смотрит на записи старше PRIVACY_CLEANUP_NOT_BEFORE.
//
// По умолчанию режим сухого прогона: считаем и пишем в лог, но ничего не удаляем.
// Включается только явным PRIVACY_CLEANUP_ENABLED=true после проверки логов.
const PRIVACY_CLEANUP_ENABLED = process.env.PRIVACY_CLEANUP_ENABLED === 'true';
const PRIVACY_CLEANUP_NOT_BEFORE = process.env.PRIVACY_CLEANUP_NOT_BEFORE || '2026-09-19';
const PRIVACY_CLEANUP_MAX_BATCH = Math.max(1, parseInt(process.env.PRIVACY_CLEANUP_MAX_BATCH || '25', 10) || 25);

async function findAbandonedRegistrations(client) {
  const result = await client.query(`
    SELECT u.id FROM users u
    WHERE COALESCE(u.consent_pd, FALSE) = FALSE
      AND COALESCE(u.is_registered, FALSE) = FALSE
      AND COALESCE(u.is_admin, FALSE) = FALSE
      AND COALESCE(u.can_manage_bookings, FALSE) = FALSE
      AND COALESCE(u.approval_status, 'none') = 'none'
      AND u.pwa_token IS NULL
      AND u.phone IS NULL
      AND u.company IS NULL
      AND u.last_name IS NULL
      AND COALESCE(u.balance, 0) = 0
      AND COALESCE(u.gold_balance, 0) = 0
      AND COALESCE(u.xp_points, 0) = 0
      AND COALESCE(u.deals_closed, 0) = 0
      AND u.created_at < NOW() - INTERVAL '24 hours'
      AND u.created_at >= $1::timestamp
      AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.user_id = u.id)
      AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id)
      AND NOT EXISTS (SELECT 1 FROM event_registrations er WHERE er.user_id = u.id)
      AND NOT EXISTS (SELECT 1 FROM quest_completions qc WHERE qc.user_id = u.id)
      AND NOT EXISTS (
        SELECT 1 FROM user_missions um
        WHERE um.user_id = u.id
          AND (COALESCE(um.progress, 0) > 0 OR COALESCE(um.completed, FALSE) OR COALESCE(um.rewarded, FALSE))
      )
    ORDER BY u.created_at
  `, [PRIVACY_CLEANUP_NOT_BEFORE]);
  return result.rows.map(row => row.id);
}

cron.schedule('17 3 * * *', async () => {
  try {
    await withTransaction(async (client) => {
      const ids = await findAbandonedRegistrations(client);
      if (!ids.length) return;

      if (!PRIVACY_CLEANUP_ENABLED) {
        console.log(`Privacy cleanup [dry-run]: ${ids.length} кандидатов, удаление выключено ` +
          `(PRIVACY_CLEANUP_ENABLED != true). ID: ${ids.slice(0, 50).join(', ')}`);
        return;
      }

      // Если кандидатов внезапно много — это почти наверняка ошибка в условиях
      // или сдвинутый NOT_BEFORE. Лучше не удалить ничего и разобраться руками.
      if (ids.length > PRIVACY_CLEANUP_MAX_BATCH) {
        console.error(`Privacy cleanup ОСТАНОВЛЕН: кандидатов ${ids.length} > лимита ${PRIVACY_CLEANUP_MAX_BATCH}. ` +
          `Ничего не удалено, проверьте PRIVACY_CLEANUP_NOT_BEFORE и условия отбора.`);
        return;
      }

      // Пустые заготовки миссий создаются автоматически при первом входе и держат
      // внешний ключ на users. Реальный прогресс сюда не попадает — он отсеян выше.
      await client.query('DELETE FROM user_missions WHERE user_id = ANY($1::int[])', [ids]);
      await client.query('DELETE FROM account_link_codes WHERE user_id = ANY($1::int[])', [ids]);
      await client.query('DELETE FROM user_identities WHERE user_id = ANY($1::int[])', [ids]);
      await client.query('DELETE FROM users WHERE id = ANY($1::int[])', [ids]);
      console.log(`Privacy cleanup: удалено ${ids.length} брошенных входов (ID: ${ids.join(', ')})`);
    });
  } catch (e) {
    console.error('Privacy cleanup error:', e.message);
  }
});

// =============================================
// HEALTH CHECK
// =============================================
app.get('/api/compliance/status', (req, res) => {
  const operatorConfigured = Boolean(
    process.env.PD_OPERATOR_NAME &&
    process.env.PD_OPERATOR_ADDRESS &&
    process.env.PD_CONTACT_EMAIL
  );
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    documentUploadEnabled: DOCUMENT_UPLOAD_ENABLED && operatorConfigured,
    marketingBroadcastsEnabled: MARKETING_BROADCASTS_ENABLED && operatorConfigured,
    operatorConfigured,
    pdConsentVersion: PD_CONSENT_VERSION,
    marketingConsentVersion: MARKETING_CONSENT_VERSION,
    leaderboardConsentVersion: LEADERBOARD_CONSENT_VERSION,
    operator: operatorConfigured ? {
      name: process.env.PD_OPERATOR_NAME,
      address: process.env.PD_OPERATOR_ADDRESS,
      email: process.env.PD_CONTACT_EMAIL,
    } : null,
  });
});

// Диагностика бота для случаев «бот молчит»: спрашиваем у Telegram, куда он шлёт
// обновления и с какой ошибкой, и показываем, что дошло до сервера.
let telegramStatusCache = { at: 0, data: null };
app.get(['/api/telegram/status', '/api/bot/status'], async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (Date.now() - telegramStatusCache.at < 15000 && telegramStatusCache.data) return res.json(telegramStatusCache.data);
  const token = process.env.BOT_TOKEN;
  const expectedUrl = process.env.WEBHOOK_URL ? `${process.env.WEBHOOK_URL}/api/telegram-webhook` : null;
  let webhook = null;
  if (token) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${token}/getWebhookInfo`, { signal: AbortSignal.timeout(5000) });
      const info = (await r.json())?.result || {};
      webhook = {
        url: info.url || null,
        matchesExpected: !!expectedUrl && info.url === expectedUrl,
        pendingUpdates: info.pending_update_count ?? null,
        lastError: info.last_error_message || null,
        lastErrorAt: info.last_error_date ? new Date(info.last_error_date * 1000).toISOString() : null,
        allowedUpdates: info.allowed_updates || null,
      };
    } catch (e) { webhook = { error: `Telegram API недоступен: ${e.message}` }; }
  }
  let maxSubscriptions = null;
  if (isMaxEnabled()) {
    const subs = await _maxApiCall('GET', '/subscriptions').catch(() => null);
    maxSubscriptions = subs?.ok ? (subs.data?.subscriptions || []).map((x) => x.url) : { error: subs?.error || 'нет ответа' };
  }
  const data = {
    telegram: {
      mode: TELEGRAM_UPDATES_MODE,
      polling: TELEGRAM_UPDATES_MODE === 'polling' ? telegramPolling : null,
      botTokenSet: !!token,
      adminChatSet: !!process.env.ADMIN_TELEGRAM_ID,
      lastAdminNotify: lastAdminTelegramNotify,
      webhookUrlSet: !!expectedUrl,
      expectedUrl,
      webhook,
      lastRegistration: lastWebhookRegistration,
      lastUpdate: lastTelegramUpdate,
      lastStartReply,
    },
    profitbase: profitbase.status(),
    max: {
      enabled: isMaxEnabled(),
      mode: MAX_UPDATES_MODE,
      polling: MAX_UPDATES_MODE === 'polling' ? maxPolling : null,
      subscriptions: maxSubscriptions,
      lastUpdate: lastMaxUpdate,
      lastStartReply: lastMaxStartReply,
      trustInitDataIgnored: process.env.MAX_TRUST_INIT_DATA === 'true' && process.env.NODE_ENV !== 'development',
      lastAuthFailure: lastMaxAuthFailure,
    },
  };
  telegramStatusCache = { at: Date.now(), data };
  res.json(data);
});

app.get('/api/ping', async (req, res) => {
  // Внешний мониторинг (UptimeRobot и т.п.) смотрит на HTTP-код:
  // 200 — всё живо, 503 — база недоступна. Детали — для ручной диагностики.
  const details = {
    time: new Date().toISOString(),
    uptime_seconds: Math.floor(process.uptime()),
    telegram: process.env.BOT_TOKEN ? 'configured' : 'missing',
    max: isMaxEnabled() ? 'enabled' : 'disabled',
    amocrm: (process.env.AMOCRM_SUBDOMAIN && process.env.AMOCRM_TOKEN) ? 'configured' : 'missing',
    email: (process.env.SMTP_HOST && process.env.SMTP_USER) ? 'configured' : 'missing',
    admin_pin: process.env.ADMIN_PIN ? 'enabled' : 'disabled',
    last_xml_sync: lastXmlSyncAt,
    feed_failure_streaks: Object.fromEntries(feedFailureStreaks),
  };
  try {
    const dbTime = Date.now();
    await pool.query('SELECT 1');
    res.json({ status: 'ok', db: 'connected', db_latency_ms: Date.now() - dbTime, ...details });
  } catch (e) {
    res.status(503).json({ status: 'error', db: 'disconnected', error: e.message, ...details });
  }
});

app.get('/api/test-notify', async (req, res) => {
  try {
    if (process.env.ENABLE_TEST_NOTIFY !== 'true') return res.status(404).json({ error: 'Not found' });
    const usersRes = await pool.query('SELECT telegram_id, first_name FROM users WHERE is_admin = TRUE LIMIT 1');
    if (usersRes.rows.length === 0) return res.json({ error: 'No admin found' });
    const admin = usersRes.rows[0];
    const result = await notifyUserTelegram(admin.telegram_id, '🔔 <b>Тестовое уведомление</b>\n\nЕсли ты это видишь — уведомления работают!');
    res.json({ sent_to: admin.telegram_id, name: admin.first_name, telegram_response: result });
  } catch (e) { res.json({ error: e.message }); }
});

// =============================================
// API: АВТОРИЗАЦИЯ
// =============================================
app.post('/api/auth', rateLimitAuth(900000, 30, 1000), async (req, res) => {
  const { initData } = req.body;
  if (!initData) return res.status(400).json({ error: 'No data' });
  try {
    const tgUser = parseTelegramUser(initData);
    if (!tgUser) return res.status(401).json({ error: 'Invalid initData signature' });
    let existing = await findUserByIdentity('telegram', tgUser.id);
    if (!existing) {
      const created = await pool.query('INSERT INTO users (telegram_id, gold_balance, balance) VALUES ($1, 0, 0) RETURNING *', [tgUser.id]);
      existing = created.rows[0];
    }
    // Держим таблицу идентичностей в актуальном состоянии на каждом входе
    await attachIdentity(pool, existing.id, 'telegram', tgUser.id)
      .catch(e => console.warn('[identities] telegram:', e.message));
    // Обновить серию входов
    const user = existing;
    if (user.platform !== 'telegram') {
      await pool.query("UPDATE users SET platform = 'telegram' WHERE id = $1", [user.id]);
      user.platform = 'telegram';
    }
    // Генерировать PWA-токен если его нет
    if (user.consent_pd || user.is_registered) user.pwa_token = await ensurePwaToken(user);
    // Имя из подписанного initData используется для текущего экрана, но до
    // согласия не записывается в постоянную базу.
    if (!user.consent_pd && !user.is_registered) {
      user.first_name = tgUser.first_name || '';
      user.username = tgUser.username || null;
    }
    const today = new Date().toISOString().slice(0, 10);
    const lastLogin = user.last_login_date ? new Date(user.last_login_date).toISOString().slice(0, 10) : null;
    if (lastLogin !== today) {
      const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
      const newStreak = (lastLogin === yesterday) ? (user.login_streak || 0) + 1 : 1;
      await pool.query('UPDATE users SET last_login_date = $1, login_streak = $2 WHERE id = $3', [today, newStreak, user.id]);
      user.login_streak = newStreak;
      user.last_login_date = today;
      // Проверить миссии входов (асинхронно)
      checkMissions(user.id, 'login').catch(() => {});
    }
    if (user) user.avatar_url = avatarPath(user);
    setPwaSessionCookie(res, user.pwa_token);
    res.json({ user });
  } catch (e) {
    console.error('Auth error:', e);
    res.status(500).json({ error: 'Auth error' });
  }
});

// =============================================
// API: АВТОРИЗАЦИЯ ПО PWA-ТОКЕНУ
// =============================================
app.post('/api/auth/token', rateLimitAuth(900000, 30, 1000), async (req, res) => {
  const { token } = req.body;
  if (!token) return res.status(400).json({ error: 'No token' });
  try {
    const result = await pool.query('SELECT * FROM users WHERE pwa_token = $1', [token]);
    if (result.rows.length === 0) return res.status(401).json({ error: 'Invalid token' });
    const user = result.rows[0];
    if (isPwaTokenIdle(user)) {
      return res.status(401).json({ error: 'Сессия истекла. Откройте приложение через Telegram или MAX, чтобы войти заново.' });
    }
    touchPwaToken(user);
    // Обновить серию входов
    const today = new Date().toISOString().slice(0, 10);
    const lastLogin = user.last_login_date ? new Date(user.last_login_date).toISOString().slice(0, 10) : null;
    if (lastLogin !== today) {
      const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
      const newStreak = (lastLogin === yesterday) ? (user.login_streak || 0) + 1 : 1;
      await pool.query('UPDATE users SET last_login_date = $1, login_streak = $2 WHERE id = $3', [today, newStreak, user.id]);
      user.login_streak = newStreak;
      checkMissions(user.id, 'login').catch(() => {});
    }
    if (user) user.avatar_url = avatarPath(user);
    setPwaSessionCookie(res, user.pwa_token);
    res.json({ user });
  } catch (e) {
    console.error('Token auth error:', e);
    res.status(500).json({ error: 'Auth error' });
  }
});

app.get('/api/auth/session', rateLimitAuth(900000, 60, 1000), async (req, res) => {
  const token = req.pwaSessionToken || readCookie(req, 'kp_session');
  if (!token) return res.status(401).json({ error: 'No session' });
  try {
    const result = await pool.query('SELECT * FROM users WHERE pwa_token = $1', [token]);
    if (!result.rows.length) return res.status(401).json({ error: 'Invalid session' });
    const user = result.rows[0];
    if (isPwaTokenIdle(user)) return res.status(401).json({ error: 'Session expired' });
    touchPwaToken(user);
    user.avatar_url = avatarPath(user);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ user });
  } catch (e) {
    res.status(500).json({ error: 'Auth error' });
  }
});

// =============================================
// API: АВТОРИЗАЦИЯ ЧЕРЕЗ MAX MESSENGER
// =============================================
// Зеркало /api/auth, но валидирует MAX initData и работает с колонкой max_id.
// Endpoint возвращает 503 если MAX_ENABLED != 'true' — это безопасный no-op.
app.post('/api/auth/max', rateLimitAuth(900000, 30, 1000), async (req, res) => {
  if (!isMaxEnabled()) {
    return res.status(503).json({ error: 'MAX platform отключена. Установите MAX_ENABLED=true.' });
  }
  const { initData } = req.body;
  if (!initData) return res.status(400).json({ error: 'No data' });
  try {
    const maxUser = parseMaxInitData(initData);
    if (!maxUser || !maxUser.id) return res.status(401).json({ error: 'Invalid MAX initData signature' });

    const isAdminMaxId = process.env.ADMIN_MAX_ID && String(maxUser.id) === String(process.env.ADMIN_MAX_ID);

    let existing = await findUserByIdentity('max', maxUser.id);
    if (!existing) {
      const created = await pool.query(
        `INSERT INTO users (max_id, platform, gold_balance, balance, is_admin, is_registered)
         VALUES ($1, 'max', 0, 0, $2, $2) RETURNING *`,
        [maxUser.id, isAdminMaxId]
      );
      existing = created.rows[0];
    } else if (isAdminMaxId && !existing.is_admin) {
      // Если юзер уже есть, но флаг admin ещё не выставлен — ставим
      await pool.query('UPDATE users SET is_admin = TRUE, is_registered = TRUE WHERE id = $1', [existing.id]);
      existing.is_admin = true;
      existing.is_registered = true;
    }
    await attachIdentity(pool, existing.id, 'max', maxUser.id)
      .catch(e => console.warn('[identities] max:', e.message));
    const user = existing;
    if (user.platform !== 'max') {
      await pool.query("UPDATE users SET platform = 'max' WHERE id = $1", [user.id]);
      user.platform = 'max';
    }

    // Генерировать PWA-токен если нет (универсальный, единая логика с Telegram)
    if (user.consent_pd || user.is_registered) user.pwa_token = await ensurePwaToken(user);
    if (!user.consent_pd && !user.is_registered) {
      user.first_name = maxUser.first_name || '';
      user.username = maxUser.username || null;
    }

    // Серия входов (единая логика с Telegram)
    const today = new Date().toISOString().slice(0, 10);
    const lastLogin = user.last_login_date ? new Date(user.last_login_date).toISOString().slice(0, 10) : null;
    if (lastLogin !== today) {
      const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
      const newStreak = (lastLogin === yesterday) ? (user.login_streak || 0) + 1 : 1;
      await pool.query('UPDATE users SET last_login_date = $1, login_streak = $2 WHERE id = $3', [today, newStreak, user.id]);
      user.login_streak = newStreak;
      user.last_login_date = today;
      checkMissions(user.id, 'login').catch(() => {});
    }
    if (user) user.avatar_url = avatarPath(user);
    setPwaSessionCookie(res, user.pwa_token);
    res.json({ user });
  } catch (e) {
    console.error('[MAX] Auth error:', e);
    res.status(500).json({ error: 'Auth error' });
  }
});

async function applyApplicationDecision(userId, action) {
  const result = await decideApplication(userId, action);
  if (result.ok) clearApplicationNotifications(Number(userId));
  return result;
}

async function decideApplication(userId, action) {
  const id = Number(userId);
  if (!id || !['approve', 'reject'].includes(action)) {
    return { ok: false, status: 'bad_request', message: 'Некорректное действие' };
  }

  const userRes = await pool.query('SELECT * FROM users WHERE id = $1', [id]);
  if (userRes.rows.length === 0) {
    return { ok: false, status: 'not_found', message: 'Заявка не найдена' };
  }

  const user = userRes.rows[0];
  if (action === 'approve') {
    let result;
    try {
      result = await withTransaction(async (client) => {
        const sourceRes = await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [id]);
        if (sourceRes.rows.length === 0) throw { status: 'not_found', message: 'Заявка не найдена' };
        const source = sourceRes.rows[0];

        if (source.phone_normalized) {
          await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`phone:${source.phone_normalized}`]);
          const targetRes = await client.query(`
            SELECT * FROM users
            WHERE id != $1
              AND phone_normalized = $2
              AND approval_status = 'approved'
              AND is_registered = TRUE
            ORDER BY created_at ASC, id ASC
            FOR UPDATE
          `, [source.id, source.phone_normalized]);
          const target = targetRes.rows.find(row => getIdentityMergeConflict(row, source) === null);
          if (target) {
            const linkedUser = await mergeUserIdentity(client, target, source);
            const updated = await client.query(`
              UPDATE users
              SET is_registered = TRUE,
                  approval_status = 'approved',
                  platform = COALESCE($1, platform),
                  consent_pd = COALESCE(consent_pd, $2),
                  consent_pd_at = COALESCE(consent_pd_at, $3)
              WHERE id = $4
              RETURNING *
            `, [source.platform || null, source.consent_pd || false, source.consent_pd_at || null, linkedUser.id]);
            return { user: updated.rows[0] || linkedUser, linked: true };
          }
          if (targetRes.rows.length > 0) {
            return {
              user: source,
              linked: false,
              conflict: true,
              message: 'Телефон уже привязан к другому аккаунту этого же мессенджера',
            };
          }
        }

        const updated = await client.query(
          `UPDATE users SET is_registered = TRUE, approval_status = 'approved' WHERE id = $1 RETURNING *`,
          [source.id]
        );
        return { user: updated.rows[0], linked: false };
      });
    } catch (e) {
      // 23505 — сработал idx_users_phone_approved: у номера уже есть одобренный
      // владелец, а слияние не подошло (например, тот же мессенджер уже занят).
      // Заявка при этом остаётся pending и никуда из админки не пропадает.
      if (e && e.code === '23505') {
        return {
          ok: false,
          status: 'bad_request',
          message: 'Этот телефон уже закреплён за другим одобренным аккаунтом. Заявка оставлена в списке — разберите вручную.',
        };
      }
      throw e;
    }

    if (result.conflict) {
      return { ok: false, status: 'bad_request', message: result.message };
    }

    if (result.linked) {
      notifyUser(result.user, `🔗 <b>Готово!</b>\n\nВаш второй мессенджер привязан к существующему аккаунту Клуба Партнёров.`);
      return { ok: true, label: 'ПРИВЯЗАНО', notification: '🔗 Привязано!' };
    }

    notifyUser(result.user, `🎉 <b>Добро пожаловать в Клуб Партнёров!</b>\n\nПривет, ${escapeHtml(result.user.first_name || 'партнёр')}! Ваша заявка одобрена.`);
    return { ok: true, label: 'ОДОБРЕНО', notification: '✅ Одобрено!' };
  }

  await pool.query(`UPDATE users SET approval_status = 'rejected' WHERE id = $1`, [id]);
  notifyUser(user, `❌ <b>Заявка отклонена</b>\n\nЕсли это ошибка, свяжитесь с отделом продаж.`);
  return { ok: true, label: 'ОТКЛОНЕНО', notification: '❌ Отклонено' };
}

function getIdentityMergeConflict(target, source) {
  if (source.telegram_id && target.telegram_id && String(source.telegram_id) !== String(target.telegram_id)) {
    return 'telegram';
  }
  if (source.max_id && target.max_id && String(source.max_id) !== String(target.max_id)) {
    return 'max';
  }
  return null;
}

async function mergeUserIdentity(client, target, source) {
  if (!target || !source || Number(target.id) === Number(source.id)) return target;
  const conflict = getIdentityMergeConflict(target, source);
  if (conflict) {
    throw {
      status: 409,
      msg: conflict === 'telegram'
        ? 'Этот телефон уже привязан к другому Telegram-аккаунту'
        : 'Этот телефон уже привязан к другому MAX-аккаунту',
    };
  }

  // Сначала освобождаем уникальные внешние ID у временной записи,
  // потом переносим их на основного пользователя.
  await client.query(
    'UPDATE users SET telegram_id = NULL, max_id = NULL, pwa_token = NULL, phone_normalized = NULL WHERE id = $1',
    [source.id]
  );

  // Способы входа переезжают на основной аккаунт. Конфликт «у цели уже есть ID этого
  // мессенджера» отсечён выше в getIdentityMergeConflict, поэтому уникальный индекс
  // (user_id, provider) здесь не сработает.
  await client.query('UPDATE user_identities SET user_id = $1 WHERE user_id = $2', [target.id, source.id]);

  await client.query('UPDATE bookings SET user_id = $1 WHERE user_id = $2', [target.id, source.id]);
  await client.query('UPDATE orders SET user_id = $1 WHERE user_id = $2', [target.id, source.id]);
  await client.query('UPDATE gold_ledger SET user_id = $1 WHERE user_id = $2', [target.id, source.id]);

  await client.query(`
    DELETE FROM event_registrations src
    USING event_registrations dst
    WHERE src.user_id = $1 AND dst.user_id = $2 AND src.event_id = dst.event_id
  `, [source.id, target.id]);
  await client.query('UPDATE event_registrations SET user_id = $1 WHERE user_id = $2', [target.id, source.id]);

  await client.query(`
    DELETE FROM quest_completions src
    USING quest_completions dst
    WHERE src.user_id = $1 AND dst.user_id = $2 AND src.quest_id = dst.quest_id
  `, [source.id, target.id]);
  await client.query('UPDATE quest_completions SET user_id = $1 WHERE user_id = $2', [target.id, source.id]);

  await client.query(`
    DELETE FROM user_missions src
    USING user_missions dst
    WHERE src.user_id = $1 AND dst.user_id = $2 AND src.mission_id = dst.mission_id
  `, [source.id, target.id]);
  await client.query('UPDATE user_missions SET user_id = $1 WHERE user_id = $2', [target.id, source.id]);

  const updated = await client.query(`
    UPDATE users
    SET telegram_id = COALESCE(telegram_id, $1),
        max_id = COALESCE(max_id, $2),
        pwa_token = COALESCE(pwa_token, $3),
        phone_verified_at = COALESCE(phone_verified_at, $5),
        phone_verified_source = COALESCE(phone_verified_source, $6),
        -- Накопленное на второй записи не пропадает: балансы и опыт складываем,
        -- серию входов берём наибольшую. Обычно источник пустой, но если человек
        -- успел пожить во втором мессенджере — он это не потеряет.
        balance = COALESCE(balance, 0) + $7,
        gold_balance = COALESCE(gold_balance, 0) + $8,
        xp_points = COALESCE(xp_points, 0) + $9,
        deals_closed = COALESCE(deals_closed, 0) + $10,
        login_streak = GREATEST(COALESCE(login_streak, 0), $11)
    WHERE id = $4
    RETURNING *
  `, [
    source.telegram_id || null,
    source.max_id || null,
    source.pwa_token || null,
    target.id,
    // Подтверждение номера, принесённое заявкой, не теряем при слиянии
    source.phone_verified_at || null,
    source.phone_verified_source || null,
    source.balance || 0,
    source.gold_balance || 0,
    source.xp_points || 0,
    source.deals_closed || 0,
    source.login_streak || 0,
  ]);

  // Раньше здесь был DELETE — заявка исчезала бесследно в момент одобрения.
  // Теперь строка остаётся, но полностью «обесточена»: внешние ID уже сняты выше,
  // is_registered = FALSE убирает её из рейтингов и рассылок, статус 'linked'
  // выводит её из списка заявок и из-под уникального индекса по телефону.
  await client.query(`
    UPDATE users
    SET is_registered = FALSE,
        approval_status = 'linked',
        merged_into_user_id = $1,
        balance = 0,
        gold_balance = 0,
        xp_points = 0,
        deals_closed = 0
    WHERE id = $2
  `, [target.id, source.id]);
  return updated.rows[0] || target;
}

// =============================================
// API: WEBHOOK MAX MESSENGER
// =============================================
// Принимает обновления от MAX (новые сообщения, callback'и).
// На старте просто логируем — обработка событий по мере необходимости.
// Одно обновление MAX — из вебхука или из long polling.
let lastMaxUpdate = null;
let lastMaxStartReply = null;
async function handleMaxUpdate(update) {
  try {
    console.log('[MAX] update:', JSON.stringify(update).slice(0, 500));
    const updateType = update?.update_type;
    const text = getMaxUpdateText(update).toLowerCase();
    lastMaxUpdate = { at: new Date().toISOString(), kind: updateType || 'other' };

    if (updateType === 'message_callback') {
      const payload = getMaxCallbackPayload(update);
      const callbackId = getMaxCallbackId(update);
      const [action, userIdStr] = String(payload).split('_');
      const actorId = getMaxUpdateUserId(update);

      // Решение по заявке — только админ: из ADMIN_MAX_ID или пользователь с is_admin,
      // привязанный к этому аккаунту MAX.
      const isEnvAdmin = !!process.env.ADMIN_MAX_ID && String(actorId) === String(process.env.ADMIN_MAX_ID);
      const actor = !isEnvAdmin && actorId ? await findUserByIdentity('max', String(actorId)).catch(() => null) : null;
      if (!isEnvAdmin && !actor?.is_admin) {
        await answerMaxCallback(callbackId, 'Недостаточно прав');
        return;
      }

      if (action === 'approve' || action === 'reject') {
        const result = await applyApplicationDecision(userIdStr, action);
        const originalText = getMaxMessageText(update) || 'Заявка обработана';
        const statusLine = result.ok ? `\n\n${action === 'approve' ? '✅' : '❌'} <b>${result.label}</b>` : `\n\n⚠️ <b>${result.message}</b>`;
        await answerMaxCallback(callbackId, result.notification || result.message, originalText + statusLine);
      }
      return;
    }

    if (updateType === 'bot_started' || text === '/start' || text === 'start') {
      const userId = getMaxUpdateUserId(update);
      const firstName = update?.user?.first_name || update?.user?.name || update?.message?.sender?.first_name || update?.message?.sender?.name || '';
      const welcome = buildWelcomeText(firstName);
      // Та же картинка, что в Telegram (WELCOME_IMAGE_URL); не ушла — шлём текстом.
      const image = process.env.WELCOME_IMAGE_URL;
      let sent = image
        ? await sendMaxMessage(userId, welcome, [{ type: 'image', payload: { url: image } }, ...buildMaxStartKeyboard()])
        : null;
      if (!sent?.ok) sent = await sendMaxMessage(userId, welcome, buildMaxStartKeyboard());
      lastMaxStartReply = { at: new Date().toISOString(), ok: !!sent?.ok, error: sent?.ok ? null : (sent?.error || 'нет ответа') };
    }
  } catch (e) {
    console.error('[MAX] update error:', e.message);
  }
}

app.post('/api/max-webhook', async (req, res) => {
  if (!isMaxEnabled()) return res.sendStatus(404);
  // В режиме polling вебхук не подписан: всё, что приходит сюда, — не от MAX.
  if (MAX_UPDATES_MODE !== 'webhook') return res.sendStatus(200);
  // Подпись проверяем, когда секрет задан (он же передаётся MAX при подписке).
  if (process.env.MAX_WEBHOOK_SECRET && req.get('X-Max-Bot-Api-Secret') !== process.env.MAX_WEBHOOK_SECRET) {
    console.warn('[MAX] webhook secret mismatch');
    return res.sendStatus(403);
  }
  res.status(200).json({ ok: true });
  const updates = Array.isArray(req.body?.updates) ? req.body.updates : [req.body];
  for (const update of updates) await handleMaxUpdate(update);
});

// =============================================
// АВАТАРКА
// =============================================
app.post('/api/avatar', async (req, res) => {
  try {
    const { initData, avatarData } = req.body;
    const dbUser = await resolveDbUser(initData);
    if (!dbUser) return res.status(401).json({ error: 'Invalid signature' });
    if (!avatarData) return res.status(400).json({ error: 'No avatar data' });
    if (typeof avatarData !== 'string' || avatarData.length > 1400000) return res.status(400).json({ error: 'Image too large' });
    // Только картинка в base64. Иначе вместо фото можно положить HTML со скриптом,
    // и ссылка /api/avatar/<id> выполнит его от имени нашего домена.
    if (!AVATAR_DATA_URL_RE.test(avatarData)) return res.status(400).json({ error: 'Нужна картинка JPEG, PNG или WebP' });
    await pool.query('UPDATE users SET avatar_url = $1 WHERE id = $2', [avatarData, dbUser.id]);
    res.json({ success: true, avatar_url: avatarPath({ id: dbUser.id, avatar_url: avatarData }) });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

// Отдача аватарки как обычной картинки. Списки и профили теперь содержат лёгкую
// ссылку /api/avatar/<id> вместо мегабайтного base64 — браузер грузит фото
// отдельно и кэширует. В ответе только изображение, без имён и телефонов.
const AVATAR_DATA_URL_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

function avatarPath(userRow) {
  if (!userRow?.avatar_url) return null;
  const secret = process.env.AVATAR_SIGNING_SECRET || process.env.ADMIN_SECRET || process.env.BOT_TOKEN;
  if (!secret) return null;
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const sig = crypto.createHmac('sha256', secret).update(`${userRow.id}:${exp}`).digest('hex');
  const v = crypto.createHash('sha1').update(String(userRow.avatar_url)).digest('hex').slice(0, 8);
  return `/api/avatar/${userRow.id}?v=${v}&exp=${exp}&sig=${sig}`;
}

app.get('/api/avatar/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).end();
    const secret = process.env.AVATAR_SIGNING_SECRET || process.env.ADMIN_SECRET || process.env.BOT_TOKEN;
    const exp = Number(req.query.exp);
    const supplied = String(req.query.sig || '');
    if (!secret || !Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000) || !/^[a-f0-9]{64}$/.test(supplied)) {
      return res.status(403).end();
    }
    const expected = crypto.createHmac('sha256', secret).update(`${id}:${exp}`).digest('hex');
    if (!crypto.timingSafeEqual(Buffer.from(supplied, 'hex'), Buffer.from(expected, 'hex'))) {
      return res.status(403).end();
    }
    const r = await pool.query('SELECT avatar_url FROM users WHERE id = $1', [id]);
    const data = r.rows[0]?.avatar_url;
    // Старые записи не проверялись при загрузке: отдаём только настоящие картинки,
    // без редиректов на внешние адреса и без HTML/SVG.
    const match = String(data || '').match(AVATAR_DATA_URL_RE);
    if (!match) return res.status(404).end();
    const buf = Buffer.from(String(data).slice(String(data).indexOf(',') + 1), 'base64');
    res.setHeader('Content-Type', `image/${match[1]}`);
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cache-Control', 'private, max-age=900');
    res.send(buf);
  } catch (e) { res.status(500).end(); }
});

// =============================================
// РЕГИСТРАЦИЯ С МОДЕРАЦИЕЙ
// =============================================
app.post('/api/register', rateLimitByUser(900000, 15), async (req, res) => {
  const {
    initData, phone, consentPd,
    consentMarketing = false, consentLeaderboard = false, contactResponse,
  } = req.body;
  const companyType = req.body.companyType === 'ip' ? 'ip' : 'agency';
  // Имя и агентство видят админ в уведомлении и все партнёры в рейтинге:
  // только строка разумной длины, без объектов и мегабайтов текста.
  const cleanField = (v) => (typeof v === 'string' ? v.trim().slice(0, 100) : '');
  const firstName = cleanField(req.body.firstName);
  const lastName = cleanField(req.body.lastName);
  const company = cleanField(req.body.company);
  try {
    const authUser = await resolveDbUser(initData);
    if (!authUser) return res.status(401).json({ error: 'Invalid signature' });
    if (!consentPd) return res.status(400).json({ error: 'Необходимо согласие на обработку персональных данных' });

    // Если пользователь поделился контактом через Telegram — номер берём из подписи,
    // а не из поля ввода: это снимает опечатки и попытки указать чужой номер.
    // Контакт обязан принадлежать тому же Telegram-аккаунту, под которым идёт вход.
    let verifiedPhone = null;
    if (contactResponse) {
      const contact = validateTelegramContact(contactResponse);
      if (contact && authUser.telegram_id && String(contact.user_id) === String(authUser.telegram_id)) {
        verifiedPhone = contact.phone_number;
      } else {
        console.warn('[register] contact отклонён: подпись невалидна или user_id не совпал');
      }
    }

    const effectivePhone = verifiedPhone || phone;
    const phoneNormalized = normalizePhone(effectivePhone);
    if (!phoneNormalized || phoneNormalized.length < 10) {
      return res.status(400).json({ error: 'Некорректный телефон' });
    }

    const registrationResult = await withTransaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`phone:${phoneNormalized}`]);

      const currentRes = await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [authUser.id]);
      if (currentRes.rows.length === 0) throw { status: 401, msg: 'Invalid signature' };
      const current = currentRes.rows[0];

      const samePhoneRes = await client.query(`
        SELECT * FROM users
        WHERE phone_normalized = $1 AND id != $2
        ORDER BY
          CASE WHEN approval_status = 'approved' THEN 0 WHEN is_registered THEN 1 ELSE 2 END,
          created_at ASC,
          id ASC
        FOR UPDATE
      `, [phoneNormalized, current.id]);

      const approvedMatch = samePhoneRes.rows.find(row => row.approval_status === 'approved' && row.is_registered);
      const pendingMatch = samePhoneRes.rows.find(row => row.approval_status === 'pending');
      const alreadyApproved = current.approval_status === 'approved' || (current.is_registered === true && current.approval_status !== 'rejected');

      // Одобренный пользователь меняет телефон на номер другого одобренного аккаунта.
      // Раньше это молча создавало задвоение, теперь бы упёрлось в idx_users_phone_approved —
      // отвечаем понятной ошибкой до записи, ничего не меняя.
      if (alreadyApproved && approvedMatch) {
        throw { status: 400, msg: 'Этот номер уже закреплён за другим аккаунтом Клуба' };
      }

      const updated = await client.query(`
        UPDATE users
        SET first_name = $1,
            last_name = $2,
            company_type = $3,
            company = $4,
            phone = $5,
            phone_normalized = $6,
            approval_status = CASE WHEN $7::boolean THEN 'approved' ELSE 'pending' END,
            is_registered = CASE WHEN $7::boolean THEN TRUE ELSE is_registered END,
            consent_pd = TRUE,
            consent_pd_at = NOW(),
            consent_pd_version = $11,
            consent_pd_ip_hash = $12,
            consent_pd_user_agent = $13,
            marketing_consent = $14,
            marketing_consent_at = CASE WHEN $14::boolean THEN NOW() ELSE NULL END,
            marketing_consent_version = CASE WHEN $14::boolean THEN $15 ELSE NULL END,
            leaderboard_consent = $16,
            leaderboard_consent_at = CASE WHEN $16::boolean THEN NOW() ELSE NULL END,
            leaderboard_consent_version = CASE WHEN $16::boolean THEN $17 ELSE NULL END,
            platform = $8,
            phone_verified_at = CASE WHEN $10::boolean THEN NOW() ELSE NULL END,
            phone_verified_source = CASE WHEN $10::boolean THEN 'telegram_contact' ELSE NULL END
        WHERE id = $9
        RETURNING *
      `, [
        alreadyApproved ? (current.first_name || firstName) : firstName,
        alreadyApproved ? (current.last_name || lastName) : lastName,
        alreadyApproved ? (current.company_type || companyType || 'agency') : (companyType || 'agency'),
        alreadyApproved ? (current.company || company) : company,
        effectivePhone,
        phoneNormalized,
        alreadyApproved,
        authUser._platform || current.platform || 'telegram',
        current.id,
        !!verifiedPhone,
        PD_CONSENT_VERSION,
        hashComplianceValue(req.ip),
        String(req.get('user-agent') || '').slice(0, 500),
        consentMarketing === true,
        MARKETING_CONSENT_VERSION,
        consentLeaderboard === true,
        LEADERBOARD_CONSENT_VERSION,
      ]);

      return {
        user: updated.rows[0],
        linked: false,
        alreadyApproved,
        phoneVerified: !!verifiedPhone,
        needsAdminLinkApproval: !alreadyApproved && !!approvedMatch,
        duplicatePending: !alreadyApproved && !!pendingMatch,
      };
    });

    const userId = registrationResult.user.id;
    if (!registrationResult.user.pwa_token) {
      const token = crypto.randomBytes(32).toString('hex');
      await pool.query('UPDATE users SET pwa_token = $1, pwa_token_used_at = NOW() WHERE id = $2', [token, userId]);
      registrationResult.user.pwa_token = token;
    }
    const platform = authUser._platform || 'telegram';
    const typeLabel = companyType === 'ip' ? 'ИП' : 'Агентство';
    const platformLabel = platform === 'max' ? '🟣 MAX' : '✈️ Telegram';
    // Админу важно видеть, подтверждён ли номер самим мессенджером или введён руками —
    // от этого зависит, насколько внимательно проверять заявку на привязку.
    const phoneLabel = registrationResult.phoneVerified
      ? `${effectivePhone} ✅ подтверждён Telegram`
      : `${effectivePhone} ⚠️ введён вручную`;
    if (registrationResult.alreadyApproved) {
      notifyAdmin(
        `ℹ️ <b>Пользователь обновил профиль</b>\n\n👤 ${escapeHtml(registrationResult.user.first_name || firstName)} ${escapeHtml(registrationResult.user.last_name || lastName || '')}\n🏢 ${escapeHtml(registrationResult.user.company || company)}\n📞 ${escapeHtml(phoneLabel)}\n📲 Вход: ${platformLabel}`
      );
    } else {
      const requestLabel = registrationResult.needsAdminLinkApproval
        ? '🔐 <b>Заявка на привязку второго мессенджера</b>'
        : registrationResult.duplicatePending
          ? '⚠️ <b>Повторная заявка с тем же телефоном</b>'
          : '📋 <b>Новая заявка на вход!</b>';
      // Имя и агентство — текст партнёра: «&» или «<» в нём ломали HTML-разметку,
      // и заявка с кнопками одобрения до админа не доходила.
      const text = `${requestLabel}\n\n👤 ${escapeHtml(firstName)} ${escapeHtml(lastName)}\n🏢 ${typeLabel}: ${escapeHtml(company)}\n📞 ${escapeHtml(phoneLabel)}\n📲 ${platformLabel}`;
      const keyboard = [[
        { text: '✅ Одобрить', callback_data: `approve_${userId}` },
        { text: '❌ Отклонить', callback_data: `reject_${userId}` }
      ]];
      // Дублируем уведомление админу в оба мессенджера (TG обязательно, MAX если включён)
      notifyAdminAboutApplication(userId, text, keyboard).catch(e => console.error('Application notify:', e.message));
    }
    res.json({
      success: true,
      status: registrationResult.user.approval_status || 'pending',
      linked: registrationResult.linked,
      alreadyApproved: registrationResult.alreadyApproved,
      user: registrationResult.user,
    });
  } catch (e) {
    console.error('Register error:', e);
    if (e.status) return res.status(e.status).json({ error: e.msg });
    res.status(500).json({ error: 'Error' });
  }
});

// Отдельное управление рекламным согласием. Отказ применяется немедленно и
// не влияет на сервисные уведомления о собственной заявке/брони.
app.post('/api/privacy/preferences', async (req, res) => {
  try {
    const user = await resolveDbUser(req.body?.initData);
    if (!user) return res.status(401).json({ error: 'Invalid signature' });
    const marketing = req.body?.marketing === true;
    await pool.query(`
      UPDATE users SET
        marketing_consent = $1,
        marketing_consent_at = CASE WHEN $1 THEN NOW() ELSE NULL END,
        marketing_consent_version = CASE WHEN $1 THEN $2 ELSE NULL END
      WHERE id = $3
    `, [marketing, MARKETING_CONSENT_VERSION, user.id]);
    logAudit(user, 'privacy.preferences_change', 'user', user.id, { marketing });
    res.json({ success: true, marketing });
  } catch (e) {
    console.error('Privacy preferences error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// =============================================
// ПРИГЛАСИТЕЛЬНЫЕ ССЫЛКИ
// =============================================
// Две постоянные ссылки: одна ведёт в Telegram-бота, вторая — в MAX.
// По ним человек попадает в мини-приложение и заполняет заявку на вступление.
app.post('/api/invite-links', async (req, res) => {
  try {
    if (!await isAdminRequest(req)) return res.status(403).json({ error: 'Forbidden' });

    const tgUsername = await getTelegramBotUsername();
    res.json({
      telegram: tgUsername ? `https://t.me/${tgUsername}` : null,
      telegramError: tgUsername ? null : 'Не удалось определить имя Telegram-бота. Проверьте BOT_TOKEN или задайте TELEGRAM_BOT_USERNAME.',
      max: isMaxEnabled() ? getMaxMiniAppLink() : null,
      maxError: isMaxEnabled() ? null : 'MAX отключён (MAX_ENABLED не равен true).',
    });
  } catch (e) {
    console.error('Invite links error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// =============================================
// ПРИВЯЗКА ВТОРОГО МЕССЕНДЖЕРА ПО ОДНОРАЗОВОМУ КОДУ
// =============================================
// Доказательство здесь — владение обеими сессиями одновременно, а не совпадение
// телефона. Поэтому админ в этом сценарии не нужен: код виден только тому, кто
// уже вошёл в одобренный аккаунт.
const LINK_CODE_TTL_MINUTES = 10;

function hashLinkCode(code) {
  return crypto.createHash('sha256').update(String(code)).digest('hex');
}

function platformOf(user) {
  return user.platform || (user.telegram_id ? 'telegram' : user.max_id ? 'max' : null);
}

// Выдать код. Доступно только одобренному пользователю.
app.post('/api/link/code', rateLimit(900000, 20), async (req, res) => {
  try {
    const authUser = await resolveDbUser(req.body.initData);
    if (!authUser) return res.status(401).json({ error: 'Invalid signature' });
    if (authUser.approval_status !== 'approved' || !authUser.is_registered) {
      return res.status(403).json({ error: 'Привязка доступна только после одобрения заявки' });
    }

    // Код шестизначный: его придётся руками перенести в другой мессенджер.
    // Короткий срок жизни и одноразовость важнее длины.
    const code = String(crypto.randomInt(100000, 1000000));
    const expiresAt = new Date(Date.now() + LINK_CODE_TTL_MINUTES * 60000);

    await withTransaction(async (client) => {
      // Прошлые невыданные коды этого пользователя гасим — активным остаётся один.
      await client.query(
        `UPDATE account_link_codes SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL`,
        [authUser.id]
      );
      await client.query(
        `INSERT INTO account_link_codes (user_id, code_hash, expires_at) VALUES ($1, $2, $3)`,
        [authUser.id, hashLinkCode(code), expiresAt]
      );
    });

    const current = platformOf(authUser);
    res.json({
      code,
      expiresAt: expiresAt.toISOString(),
      ttlMinutes: LINK_CODE_TTL_MINUTES,
      currentPlatform: current,
      targetPlatform: current === 'max' ? 'telegram' : 'max',
    });
  } catch (e) {
    console.error('Link code error:', e);
    res.status(500).json({ error: 'Не удалось создать код' });
  }
});

// Неверные коды считаем по аккаунту и по всему серверу. Код ищется среди всех
// выданных, и угаданный чужой код привязал бы мессенджер злоумышленника к чужому
// аккаунту. Лимит по IP тут не помогает: адрес берётся из X-Forwarded-For.
const LINK_FAIL_WINDOW_MS = 15 * 60 * 1000;
const LINK_FAILS_PER_USER = 5;
const LINK_FAILS_GLOBAL = 100;
const linkFails = { global: { start: 0, count: 0 }, byUser: new Map() };

function linkFailCounter(key) {
  const now = Date.now();
  let e = key === 'global' ? linkFails.global : linkFails.byUser.get(key);
  if (!e) { e = { start: now, count: 0 }; linkFails.byUser.set(key, e); }
  if (now - e.start > LINK_FAIL_WINDOW_MS) { e.start = now; e.count = 0; }
  return e;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of linkFails.byUser) if (now - v.start > LINK_FAIL_WINDOW_MS) linkFails.byUser.delete(k);
}, LINK_FAIL_WINDOW_MS);

let linkGlobalAlerted = 0;

// Погасить код из второго мессенджера и слить аккаунты.
app.post('/api/link/redeem', rateLimit(900000, 20), async (req, res) => {
  const { initData, code } = req.body;
  try {
    const authUser = await resolveDbUser(initData);
    if (!authUser) return res.status(401).json({ error: 'Invalid signature' });
    const normalizedCode = String(code || '').replace(/\D/g, '');
    if (normalizedCode.length !== 6) return res.status(400).json({ error: 'Код состоит из 6 цифр' });
    const userFails = linkFailCounter(authUser.id);
    const globalFails = linkFailCounter('global');
    if (userFails.count >= LINK_FAILS_PER_USER || globalFails.count >= LINK_FAILS_GLOBAL) {
      if (globalFails.count >= LINK_FAILS_GLOBAL && Date.now() - linkGlobalAlerted > LINK_FAIL_WINDOW_MS) {
        linkGlobalAlerted = Date.now();
        notifyAdmin('⚠️ <b>Похоже на подбор кодов привязки</b>\n\nСлишком много неверных кодов за 15 минут. Привязка мессенджеров приостановлена на 15 минут.').catch(() => {});
      }
      return res.status(429).json({ error: 'Слишком много неверных кодов. Попробуйте через 15 минут.' });
    }

    const result = await withTransaction(async (client) => {
      const codeRes = await client.query(`
        SELECT * FROM account_link_codes
        WHERE code_hash = $1 AND used_at IS NULL AND expires_at > NOW()
        FOR UPDATE
      `, [hashLinkCode(normalizedCode)]);
      if (codeRes.rows.length === 0) {
        userFails.count++;
        globalFails.count++;
        throw { status: 400, msg: 'Код неверный или истёк' };
      }
      const linkCode = codeRes.rows[0];

      if (Number(linkCode.user_id) === Number(authUser.id)) {
        throw { status: 400, msg: 'Это тот же аккаунт — код нужно вводить во втором мессенджере' };
      }

      const targetRes = await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [linkCode.user_id]);
      if (targetRes.rows.length === 0) throw { status: 400, msg: 'Аккаунт не найден' };
      const target = targetRes.rows[0];

      const sourceRes = await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [authUser.id]);
      if (sourceRes.rows.length === 0) throw { status: 401, msg: 'Invalid signature' };
      const source = sourceRes.rows[0];

      // К аккаунту уже привязан другой ID этого же мессенджера — молча перетирать нельзя.
      const conflict = getIdentityMergeConflict(target, source);
      if (conflict) {
        throw {
          status: 409,
          msg: conflict === 'telegram'
            ? 'К этому аккаунту уже привязан другой Telegram'
            : 'К этому аккаунту уже привязан другой MAX',
        };
      }

      const linkedUser = await mergeUserIdentity(client, target, source);
      await client.query(
        `UPDATE account_link_codes SET used_at = NOW(), used_by_user_id = $1 WHERE id = $2`,
        [source.id, linkCode.id]
      );
      return linkedUser;
    });

    // Заявка, которую пользователь мог подать до того, как узнал про код,
    // закрывается вместе со слиянием: mergeUserIdentity помечает строку 'linked',
    // и она уходит из списка админа — «призрачных» заявок не остаётся.
    notifyUser(result, '🔗 <b>Готово!</b>\n\nВторой мессенджер привязан к вашему аккаунту Клуба Партнёров.');
    res.json({ success: true, user: result });
  } catch (e) {
    if (e && e.status) return res.status(e.status).json({ error: e.msg });
    console.error('Link redeem error:', e);
    res.status(500).json({ error: 'Не удалось привязать аккаунт' });
  }
});

// Список заявок (админ) — ЗАЩИЩЁН
app.post('/api/applications', async (req, res) => {
  try {
    if (!await isAdminRequest(req)) return res.status(403).json({ error: 'Forbidden' });
    const result = await pool.query(
      `SELECT id, telegram_id, max_id, platform, first_name, last_name, company_type, company, phone,
              phone_verified_at, created_at
       FROM users WHERE approval_status = 'pending' ORDER BY created_at DESC`
    );
    res.json(result.rows);
  } catch (e) {
    console.error('Applications error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// Одобрить заявку (админ)
app.post('/api/applications/:userId/approve', async (req, res) => {
  try {
    if (!await isAdminRequest(req)) return res.status(403).json({ error: 'Forbidden' });
    const result = await applyApplicationDecision(req.params.userId, 'approve');
    if (!result.ok) return res.status(result.status === 'not_found' ? 404 : 400).json({ error: result.message });
    logAuditFromRequest(req, 'application.approve', 'user', req.params.userId);
    res.json({ success: true });
  } catch (e) { console.error('Approve error:', e); res.status(500).json({ error: 'Server error' }); }
});

// Отклонить заявку (админ)
app.post('/api/applications/:userId/reject', async (req, res) => {
  try {
    if (!await isAdminRequest(req)) return res.status(403).json({ error: 'Forbidden' });
    const result = await applyApplicationDecision(req.params.userId, 'reject');
    if (!result.ok) return res.status(result.status === 'not_found' ? 404 : 400).json({ error: result.message });
    logAuditFromRequest(req, 'application.reject', 'user', req.params.userId);
    res.json({ success: true });
  } catch (e) { console.error('Reject error:', e); res.status(500).json({ error: 'Server error' }); }
});

// Telegram webhook для inline-кнопок
// Приветствие по /start. Раньше Telegram-вебхук обрабатывал только нажатия кнопок,
// поэтому человек, пришедший по пригласительной ссылке и нажавший «Запустить»,
// не получал в ответ ничего и не понимал, что делать дальше.
// Документы оператора: тексты политики и условий живут у оператора, поэтому
// ссылки задаются переменными окружения. Пока ссылки нет — строка не выводится,
// чтобы не отправлять человека на несуществующую страницу.
function getOwnPrivacyPolicyUrl() {
  // Тот же адрес, что у кнопки «Открыть приложение»: на проде задан только WEBHOOK_URL.
  const base = getAppUrl().replace(/\/$/, '');
  if (missingPolicyVars().length) return null;
  return `${base}/legal/privacy-policy.html`;
}

function getLegalLinks() {
  const links = [];
  const policyUrl = process.env.PRIVACY_POLICY_URL || getOwnPrivacyPolicyUrl();
  if (policyUrl) links.push({ title: 'политикой обработки персональных данных', label: 'Политика обработки персональных данных', url: policyUrl });
  const termsUrl = process.env.TERMS_URL || (policyUrl && !process.env.PRIVACY_POLICY_URL ? policyUrl.replace(/privacy-policy\.html$/, 'terms.html') : null);
  if (termsUrl) links.push({ title: 'условиями участия в клубе', label: 'Условия участия в клубе', url: termsUrl });
  return links;
}

const escapeHtml = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Приветствие одно для Telegram и MAX: что даёт приложение, как получить доступ
// и с какими документами человек соглашается, продолжая работу.
function buildWelcomeText(firstName) {
  const name = firstName ? `, ${escapeHtml(firstName)}` : '';
  const legal = getLegalLinks();
  const legalLine = legal.length
    ? `\n\nПродолжая, вы соглашаетесь с ${legal.map(l => `<a href="${escapeHtml(l.url)}">${l.title}</a>`).join(' и ')}.`
    : '';
  return `👋 <b>Здравствуйте${name}!</b>\n\n` +
    `«Клуб Партнёров» — официальное приложение ГК «Хорошо» для риелторов и агентств недвижимости.\n\n` +
    `<b>Что внутри</b>\n` +
    `• шахматки объектов с ценами и статусами напрямую от застройщика\n` +
    `• бронирование квартиры в пару нажатий\n` +
    `• статусы ваших броней и сделок\n` +
    `• ипотечный калькулятор и карточки квартир для клиентов\n` +
    `• бонусы за сделки и активность\n\n` +
    `<b>Как начать</b>\n` +
    `Откройте приложение кнопкой ниже и заполните короткую заявку. После проверки мы откроем доступ.` +
    legalLine;
}

// Блок «Что умеет этот бот?» — его видят все до нажатия «Старт». Держим его
// в коде, чтобы ссылки на документы обновлялись вместе с переменными окружения,
// а не правились вручную в BotFather. Картинку блока по-прежнему ставит BotFather.
async function syncTelegramBotProfile() {
  const token = process.env.BOT_TOKEN;
  if (!token || process.env.TELEGRAM_SYNC_BOT_PROFILE === 'off') return;
  const legal = getLegalLinks();
  const description =
    'Официальное приложение ГК «Хорошо» для риелторов и агентств: шахматки с актуальными ценами, ' +
    'бронирование квартир, статусы сделок и бонусы за продажи.' +
    (legal.length ? '\n\n' + legal.map(l => `${l.label}: ${l.url}`).join('\n') : '');
  const shortDescription = 'Приложение для партнёров ГК «Хорошо»: шахматки, брони, сделки и бонусы';
  const api = async (method, body) => {
    const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}), signal: AbortSignal.timeout(8000),
    });
    return r.json();
  };
  try {
    const current = await api('getMyDescription');
    if (current?.result?.description !== description) {
      const res = await api('setMyDescription', { description });
      console.log('🤖 Описание бота:', res.ok ? 'обновлено' : res.description);
    }
    const currentShort = await api('getMyShortDescription');
    if (currentShort?.result?.short_description !== shortDescription) {
      await api('setMyShortDescription', { short_description: shortDescription });
    }
  } catch (e) { console.warn('🤖 Описание бота не обновлено:', e.message); }
}

// Картинка приветствия (WELCOME_IMAGE_URL). Подпись к фото ограничена 1024
// символами — приветствие в неё укладывается. Если фото не ушло, шлём текстом.
async function sendTelegramWelcome(chatId, text, keyboard) {
  const token = process.env.BOT_TOKEN;
  const image = process.env.WELCOME_IMAGE_URL;
  if (token && image) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, photo: image, caption: text, parse_mode: 'HTML',
          reply_markup: JSON.stringify({ inline_keyboard: keyboard }) }),
      });
      const result = await r.json();
      if (result.ok) return result;
      console.warn('[welcome] фото не отправилось:', result.description);
    } catch (e) { console.warn('[welcome] фото не отправилось:', e.message); }
  }
  return notifyUserTelegram(chatId, text, keyboard);
}

async function handleTelegramStart(message) {
  const chatId = message?.chat?.id;
  if (!chatId) return;
  const text = buildWelcomeText(message.from?.first_name);

  // Сначала пробуем кнопку мини-аппа — она открывает приложение прямо внутри
  // Telegram. Если бот так не настроен, Telegram вернёт ошибку, и мы повторим
  // обычной ссылкой, чтобы приглашение сработало в любом случае.
  const viaMiniApp = await sendTelegramWelcome(chatId, text, [[
    { text: '🏠 Открыть приложение', web_app: { url: getAppUrl() } },
  ]]);
  let final = viaMiniApp;
  if (!viaMiniApp?.ok) {
    console.warn('[invite] web_app-кнопка не прошла, шлём обычную ссылку:', viaMiniApp?.description || '');
    final = await sendTelegramWelcome(chatId, text, getAppOpenKeyboard());
  }
  lastStartReply = {
    at: new Date().toISOString(),
    ok: !!final?.ok,
    miniAppError: viaMiniApp?.ok ? null : (viaMiniApp?.description || viaMiniApp?.error || 'нет ответа'),
    error: final?.ok ? null : (final?.description || final?.error || 'нет ответа'),
  };
}

// Одно обновление Telegram — из вебхука или из long polling. trusted = обновление
// точно пришло от Telegram (верный секрет вебхука или getUpdates с нашим токеном):
// без этого кнопки одобрения заявок не срабатывают, а /start отвечает всегда.
async function handleTelegramUpdate(update, { trusted }) {
  try {
    const secretOk = trusted;
    const message = update?.message;
    const messageText = (message?.text || '').trim().toLowerCase();
    lastTelegramUpdate = {
      at: new Date().toISOString(),
      secretOk,
      kind: message ? (messageText.startsWith('/start') ? 'start' : 'message') : update?.callback_query ? 'callback' : 'other',
    };
    if (messageText === '/start' || messageText.startsWith('/start ') || messageText === 'start') {
      await handleTelegramStart(message);
      return;
    }

    const callback = update?.callback_query;
    if (!callback) return;
    if (!secretOk) {
      console.warn('[Telegram] admin callback without valid secret ignored');
      return;
    }
    // Кнопки «одобрить/отклонить» может нажимать только админ: из ADMIN_TELEGRAM_ID
    // или пользователь с is_admin, привязанный к этому Telegram-аккаунту.
    const fromId = String(callback.from?.id || '');
    const isEnvAdmin = !!process.env.ADMIN_TELEGRAM_ID && fromId === String(process.env.ADMIN_TELEGRAM_ID);
    const fromUser = !isEnvAdmin && fromId ? await findUserByIdentity('telegram', fromId).catch(() => null) : null;
    if (!isEnvAdmin && !fromUser?.is_admin) {
      console.warn('[Telegram] admin callback rejected:', fromId);
      return;
    }
    const data = callback.data;
    const [action, userIdStr] = data.split('_');
    const userId = parseInt(userIdStr);
    const BOT_TOKEN = process.env.BOT_TOKEN;

    if (action === 'approve') {
      const decision = await applyApplicationDecision(userId, 'approve');
      if (BOT_TOKEN) {
        await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/answerCallbackQuery`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ callback_query_id: callback.id, text: decision.notification || decision.message })
        });
        await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/editMessageText`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: callback.message.chat.id, message_id: callback.message.message_id, text: callback.message.text + `\n\n✅ <b>${decision.label || 'ОДОБРЕНО'}</b>`, parse_mode: 'HTML' })
        });
      }
    } else if (action === 'reject') {
      const decision = await applyApplicationDecision(userId, 'reject');
      if (BOT_TOKEN) {
        await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/answerCallbackQuery`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ callback_query_id: callback.id, text: decision.notification || decision.message })
        });
        await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/editMessageText`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: callback.message.chat.id, message_id: callback.message.message_id, text: callback.message.text + `\n\n❌ <b>${decision.label || 'ОТКЛОНЕНО'}</b>`, parse_mode: 'HTML' })
        });
      }
    }
  } catch (e) { console.error('Telegram update error:', e); }
}

app.post('/api/telegram-webhook', (req, res) => {
  // На обновления всегда отвечаем 200: отказ застопорил бы очередь — Telegram
  // повторяет отклонённое обновление, пока оно не пройдёт. Без WEBHOOK_URL сервер
  // вебхук не регистрирует, и проверять секрет нечего.
  const webhookSecret = process.env.WEBHOOK_URL ? telegramWebhookSecret() : null;
  const secretOk = !webhookSecret || safeEqual(req.get('X-Telegram-Bot-Api-Secret-Token') || '', webhookSecret);
  if (!secretOk && TELEGRAM_UPDATES_MODE === 'webhook') {
    console.warn('[Telegram] update without valid secret — re-registering webhook');
    repairWebhookRegistration();
  }
  res.sendStatus(200);
  // В режиме polling вебхук снят, и сюда Telegram ничего не шлёт: обрабатываем
  // только как недоверенное (то есть одним приветствием на /start).
  handleTelegramUpdate(req.body, { trusted: secretOk && TELEGRAM_UPDATES_MODE === 'webhook' });
});

// =============================================
// API: НОВОСТИ
// =============================================
app.get('/api/news', requireRegisteredRequest, async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM news ORDER BY created_at DESC');
    res.json(result.rows);
  } catch (e) { res.status(500).json({ error: 'Failed to fetch news' }); }
});

app.post('/api/news', async (req, res) => {
  try {
    if (await isAdminRequest(req)) {
      const { title, text, image_url, video_url, project_name, progress, checklist } = req.body;
      await pool.query('INSERT INTO news (title, text, image_url, video_url, project_name, progress, checklist) VALUES ($1, $2, $3, $4, $5, $6, $7)', [title, text, image_url, video_url, project_name, progress, JSON.stringify(checklist)]);
      const usersRes = MARKETING_BROADCASTS_ENABLED
        ? await pool.query('SELECT telegram_id, max_id, platform FROM users WHERE is_registered = TRUE AND marketing_consent = TRUE')
        : { rows: [] };
      const projectLabel = project_name ? ` (${project_name})` : '';
      const newsText = `📰 <b>Новая новость${projectLabel}</b>\n\n${title}\n\n${(text || '').slice(0, 150)}${(text || '').length > 150 ? '...' : ''}`;
      // Рассылка идёт в фоне с паузами — ответ админу не ждёт её завершения
      notifyUsersQueued(usersRes.rows, newsText, getAppOpenKeyboard(), `новость «${title}»`).catch(() => {});
      res.json({ success: true, recipients: usersRes.rows.length });
    } else res.status(403).json({ error: 'Forbidden' });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

// Импорт новостей с сайта застройщика. Без рассылки — см. server/newsImport.js
let newsImportRunning = false;
async function runNewsImport() {
  if (newsImportRunning) return { busy: true };
  newsImportRunning = true;
  try { return await importSiteNews(pool); }
  finally { newsImportRunning = false; }
}

app.post('/api/news/import-site', async (req, res) => {
  try {
    if (!await isAdminRequest(req)) return res.status(403).json({ error: 'Forbidden' });
    const result = await runNewsImport();
    if (result.busy) return res.status(409).json({ error: 'Импорт уже идёт' });
    res.json({ success: true, ...result, errors: result.errors.slice(0, 10) });
  } catch (e) {
    console.error('News import error:', e.message);
    res.status(502).json({ error: `Сайт не отдал новости: ${e.message}`, diagnostics: e.diagnostics || null });
  }
});

// Раз в 6 часов подтягиваем свежие новости. Отключается NEWS_IMPORT_CRON=off
const NEWS_IMPORT_CRON = process.env.NEWS_IMPORT_CRON || '40 */6 * * *';
if (NEWS_IMPORT_CRON !== 'off') {
  cron.schedule(NEWS_IMPORT_CRON, () => {
    runNewsImport().catch(e => console.error('News import cron error:', e.message));
  });
}

app.post('/api/news/unread-count', async (req, res) => {
  try {
    const dbUser = await resolveDbUser(req.body.initData);
    if (!dbUser) return res.status(401).json({ error: 'Invalid signature' });
    const lastSeen = dbUser.last_seen_news_at;
    let countRes;
    if (lastSeen) { countRes = await pool.query('SELECT COUNT(*) FROM news WHERE created_at > $1', [lastSeen]); }
    else { countRes = await pool.query('SELECT COUNT(*) FROM news'); }
    res.json({ count: parseInt(countRes.rows[0].count) });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

app.post('/api/news/mark-seen', async (req, res) => {
  try {
    const dbUser = await resolveDbUser(req.body.initData);
    if (!dbUser) return res.status(401).json({ error: 'Invalid signature' });
    await pool.query('UPDATE users SET last_seen_news_at = NOW() WHERE id = $1', [dbUser.id]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

app.delete('/api/news/:id', async (req, res) => {
  try {
    if (await isAdminRequest(req)) {
      await pool.query('DELETE FROM news WHERE id = $1', [req.params.id]);
      res.json({ success: true });
    } else res.status(403).json({ error: 'Forbidden' });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

app.put('/api/news/:id', async (req, res) => {
  try {
    if (await isAdminRequest(req)) {
      const { title, text, image_url, video_url, project_name, progress, checklist } = req.body;
      await pool.query(`UPDATE news SET title=$1, text=$2, image_url=$3, video_url=$4, project_name=$5, progress=$6, checklist=$7 WHERE id=$8`, [title, text, image_url, video_url, project_name, progress, JSON.stringify(checklist), req.params.id]);
      res.json({ success: true });
    } else res.status(403).json({ error: 'Forbidden' });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

// =============================================
// API: МАГАЗИН
// =============================================
app.get('/api/products', requireRegisteredRequest, async (req, res) => {
  try {
    const result = await pool.query("SELECT * FROM products WHERE is_active = TRUE ORDER BY currency DESC, price ASC");
    res.json(await isAdminRequest(req) ? result.rows : result.rows.map(publicProduct));
  } catch (e) { res.status(500).json({ error: 'DB Error' }); }
});

// Пустое поле — без ограничения, иначе целое число не меньше нуля.
function parseStock(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

app.post('/api/products', async (req, res) => {
  try {
    if (await isAdminRequest(req)) {
      const { title, price, currency, image_url } = req.body;
      await pool.query('INSERT INTO products (title, price, currency, image_url, stock, is_teaser) VALUES ($1, $2, $3, $4, $5, $6)',
        [title, price, currency || 'SILVER', image_url, parseStock(req.body.stock), req.body.is_teaser === true]);
      res.json({ success: true });
    } else res.status(403).json({ error: 'Forbidden' });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

app.put('/api/products/:id', async (req, res) => {
  try {
    if (await isAdminRequest(req)) {
      const { title, price, currency, image_url } = req.body;
      await pool.query('UPDATE products SET title = $1, price = $2, currency = $3, image_url = $4, stock = $5, is_teaser = $6 WHERE id = $7',
        [title, price, currency || 'SILVER', image_url, parseStock(req.body.stock), req.body.is_teaser === true, req.params.id]);
      res.json({ success: true });
    } else res.status(403).json({ error: 'Forbidden' });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

app.delete('/api/products/:id', async (req, res) => {
  try {
    if (await isAdminRequest(req)) {
      await pool.query('UPDATE products SET is_active = FALSE WHERE id = $1', [req.params.id]);
      res.json({ success: true });
    } else res.status(403).json({ error: 'Forbidden' });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

// Покупка в магазине — это заявка: золото списывается сразу (чтобы его нельзя было
// потратить дважды), приз уходит в резерв, а выдаёт его админ после проверки.
// Отказ возвращает и золото, и приз.
app.post('/api/buy', rateLimitByUser(900000, 30), async (req, res) => {
  const { initData, productId } = req.body;
  try {
    const authUser = await resolveDbUser(initData);
    if (!authUser) return res.status(401).json({ error: 'Invalid signature' });
    if (!authUser.is_registered || authUser.approval_status !== 'approved') {
      return res.status(403).json({ error: 'Магазин доступен подтверждённым партнёрам' });
    }
    const result = await withTransaction(async (client) => {
      const user = (await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [authUser.id])).rows[0];
      // Блокировка строки товара выстраивает покупателей в очередь: последний приз
      // получит один человек, а не все, кто нажал одновременно.
      const product = (await client.query('SELECT * FROM products WHERE id = $1 AND is_active = TRUE FOR UPDATE', [productId])).rows[0];
      if (!user || !product) throw { status: 404, msg: 'Товар недоступен' };
      if (product.is_teaser) throw { status: 409, msg: 'Этот приз ещё не открыт' };
      if (product.stock !== null && product.stock <= 0) throw { status: 409, msg: 'Этот приз уже забрали' };

      let order;
      if (product.currency === 'GOLD') {
        const dup = await client.query("SELECT 1 FROM orders WHERE user_id = $1 AND product_id = $2 AND status <> 'REJECTED'", [user.id, product.id]);
        if (dup.rowCount) throw { status: 409, msg: 'Вы уже оформили заявку на этот приз' };
        const gold = await goldSummary(client, user.id);
        if (gold.available < product.price) {
          throw {
            status: 400,
            msg: gold.total >= product.price
              ? `Доступно ${Math.max(gold.available, 0)} из ${gold.total} золотых: остальное ещё в заморозке после сделки или на проверке`
              : 'Не хватает золота',
          };
        }
        order = (await client.query(
          "INSERT INTO orders (user_id, product_id, price, currency, status) VALUES ($1, $2, $3, 'GOLD', 'PENDING') RETURNING *",
          [user.id, product.id, product.price]
        )).rows[0];
        await addGold(client, { userId: user.id, delta: -product.price, reason: 'order', orderId: order.id, note: product.title });
      } else {
        if ((user.balance || 0) < product.price) throw { status: 400, msg: 'Не хватает серебра' };
        await client.query('UPDATE users SET balance = balance - $1 WHERE id = $2', [product.price, user.id]);
        order = (await client.query(
          "INSERT INTO orders (user_id, product_id, price, currency, status) VALUES ($1, $2, $3, 'SILVER', 'PENDING') RETURNING *",
          [user.id, product.id, product.price]
        )).rows[0];
      }
      if (product.stock !== null) {
        await client.query('UPDATE products SET stock = stock - 1 WHERE id = $1', [product.id]);
      }
      return { order, product, user };
    });

    const { order, product, user } = result;
    const who = [user.first_name, user.last_name].filter(Boolean).join(' ') || `id ${user.id}`;
    notifyAdmin(
      `🎁 <b>Заявка на приз</b>\n\n${escapeHtml(product.title)} — ${product.price} ${product.currency === 'GOLD' ? 'золотых' : 'серебра'}\n` +
      `Партнёр: ${escapeHtml(who)}${user.company ? `, ${escapeHtml(user.company)}` : ''}\n\n` +
      `Проверьте историю золота партнёра и одобрите или отклоните заявку в админке («Товары»).`
    ).catch(() => {});
    logAudit(user, 'order.create', 'order', order.id, { product_id: product.id, price: product.price, currency: product.currency });
    res.json({ success: true, orderId: order.id, status: order.status });
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.msg });
    console.error('Buy error:', e);
    res.status(500).json({ error: 'Buy error' });
  }
});

// Админ по запросу, с проверкой PIN. Возвращает строку пользователя — нужна для журнала.
async function adminActor(req) {
  const initData = req.body?.initData || req.get('x-init-data') || '';
  const user = await resolveDbUser(typeof initData === 'string' ? initData : '');
  return user?.is_admin && adminPinOk(req) ? user : null;
}

// Золото и заявки самого партнёра — для магазина.
app.post('/api/gold/me', async (req, res) => {
  try {
    const user = await resolveDbUser(req.body?.initData);
    if (!user) return res.status(401).json({ error: 'Invalid signature' });
    const [summary, orders] = await Promise.all([
      goldSummary(pool, user.id),
      pool.query(`
        SELECT o.id, o.product_id, o.price, o.currency, o.status, o.review_note, o.created_at, p.title AS product_title
        FROM orders o LEFT JOIN products p ON p.id = o.product_id
        WHERE o.user_id = $1 ORDER BY o.created_at DESC LIMIT 50
      `, [user.id]),
    ]);
    res.json({ gold: summary, silver: user.balance || 0, holdDays: GOLD_HOLD_DAYS, orders: orders.rows });
  } catch (e) { console.error('Gold me error:', e); res.status(500).json({ error: 'Server error' }); }
});

// Заявки на призы: по умолчанию — ждущие решения
app.post('/api/admin/orders', async (req, res) => {
  try {
    if (!await adminActor(req)) return res.status(403).json({ error: 'Forbidden' });
    const status = ['PENDING', 'APPROVED', 'REJECTED', 'ALL'].includes(req.body?.status) ? req.body.status : 'PENDING';
    const result = await pool.query(`
      SELECT o.*, p.title AS product_title, p.stock AS product_stock,
             u.first_name, u.last_name, u.company, u.phone,
             (SELECT count(*)::int FROM gold_ledger g WHERE g.user_id = o.user_id AND g.reason = 'deal' AND g.voided_at IS NULL) AS verified_deals,
             (SELECT COALESCE(SUM(g.delta), 0)::int FROM gold_ledger g WHERE g.user_id = o.user_id AND g.reason = 'legacy' AND g.voided_at IS NULL) AS legacy_gold
      FROM orders o
      LEFT JOIN products p ON p.id = o.product_id
      LEFT JOIN users u ON u.id = o.user_id
      WHERE $1 = 'ALL' OR o.status = $1 OR ($1 = 'PENDING' AND o.status = 'NEW')
      ORDER BY o.created_at DESC LIMIT 200
    `, [status]);
    res.json(result.rows);
  } catch (e) { console.error('Admin orders error:', e); res.status(500).json({ error: 'Server error' }); }
});

app.post('/api/admin/orders/:id/approve', async (req, res) => {
  try {
    const admin = await adminActor(req);
    if (!admin) return res.status(403).json({ error: 'Forbidden' });
    const note = String(req.body?.note || '').trim().slice(0, 500) || null;
    const upd = await pool.query(`
      UPDATE orders SET status = 'APPROVED', reviewed_by = $2, reviewed_at = NOW(), review_note = $3
      WHERE id = $1 AND status IN ('PENDING', 'NEW') RETURNING *
    `, [req.params.id, admin.id, note]);
    const order = upd.rows[0];
    if (!order) return res.status(409).json({ error: 'Заявку уже разобрали' });
    const product = (await pool.query('SELECT title FROM products WHERE id = $1', [order.product_id])).rows[0];
    notifyUser(order.user_id, `🎉 <b>Заявка одобрена!</b>\n\n«${escapeHtml(product?.title || 'Приз')}» ваш. Мы свяжемся с вами, чтобы договориться о вручении.`).catch(() => {});
    logAudit(admin, 'order.approve', 'order', order.id, { note });
    res.json({ success: true });
  } catch (e) { console.error('Approve order error:', e); res.status(500).json({ error: 'Server error' }); }
});

app.post('/api/admin/orders/:id/reject', async (req, res) => {
  try {
    const admin = await adminActor(req);
    if (!admin) return res.status(403).json({ error: 'Forbidden' });
    const note = String(req.body?.note || '').trim().slice(0, 500);
    if (note.length < 5) return res.status(400).json({ error: 'Укажите причину отказа — её увидит партнёр' });
    const order = await withTransaction(async (client) => {
      const o = (await client.query(`
        UPDATE orders SET status = 'REJECTED', reviewed_by = $2, reviewed_at = NOW(), review_note = $3
        WHERE id = $1 AND status IN ('PENDING', 'NEW') RETURNING *
      `, [req.params.id, admin.id, note])).rows[0];
      if (!o) throw { status: 409, msg: 'Заявку уже разобрали' };
      // Возврат: золото — аннулированием списания (история остаётся), серебро — на баланс
      if (o.currency === 'GOLD') {
        const debit = (await client.query("SELECT id FROM gold_ledger WHERE order_id = $1 AND reason = 'order' AND voided_at IS NULL", [o.id])).rows;
        for (const d of debit) await voidGoldEntry(client, d.id, { actorUserId: admin.id, note: `Заявка отклонена: ${note}` });
        // Заявки до журнала списывали золото напрямую
        if (!debit.length) await addGold(client, { userId: o.user_id, delta: o.price, reason: 'order_refund', orderId: o.id, actorUserId: admin.id, note });
      } else {
        await client.query('UPDATE users SET balance = balance + $1 WHERE id = $2', [o.price, o.user_id]);
      }
      await client.query('UPDATE products SET stock = stock + 1 WHERE id = $1 AND stock IS NOT NULL', [o.product_id]);
      return o;
    });
    const product = (await pool.query('SELECT title FROM products WHERE id = $1', [order.product_id])).rows[0];
    notifyUser(order.user_id, `Заявка на «${escapeHtml(product?.title || 'приз')}» отклонена.\n\nПричина: ${escapeHtml(note)}\n\nМонеты вернулись на баланс.`).catch(() => {});
    logAudit(admin, 'order.reject', 'order', order.id, { note });
    res.json({ success: true });
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.msg });
    console.error('Reject order error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// История золота партнёра: откуда каждая монета и куда ушла
app.post('/api/admin/gold/history', async (req, res) => {
  try {
    if (!await adminActor(req)) return res.status(403).json({ error: 'Forbidden' });
    const userId = parseInt(req.body?.userId, 10);
    if (!userId) return res.status(400).json({ error: 'userId required' });
    const [summary, history] = await Promise.all([goldSummary(pool, userId), goldHistory(pool, userId)]);
    res.json({ summary, history, holdDays: GOLD_HOLD_DAYS });
  } catch (e) { console.error('Gold history error:', e); res.status(500).json({ error: 'Server error' }); }
});

// Кто из партнёров держит золото «на проверке» (перенесённое старое или замороженное
// вручную): чтобы разобрать всех разом, а не открывать каждого в «Базе».
app.post('/api/admin/gold/unverified', async (req, res) => {
  try {
    if (!await adminActor(req)) return res.status(403).json({ error: 'Forbidden' });
    const result = await pool.query(`
      SELECT u.id, u.first_name, u.last_name, u.company, u.deals_closed,
             SUM(g.delta)::int AS amount, COUNT(*)::int AS entries
      FROM gold_ledger g JOIN users u ON u.id = g.user_id
      WHERE g.voided_at IS NULL AND g.delta > 0 AND g.available_at IS NULL
      GROUP BY u.id ORDER BY amount DESC, u.id
    `);
    res.json(result.rows);
  } catch (e) { console.error('Unverified gold error:', e); res.status(500).json({ error: 'Server error' }); }
});

// Разморозить начисление досрочно (после ручной проверки)
app.post('/api/admin/gold/:entryId/release', async (req, res) => {
  try {
    const admin = await adminActor(req);
    if (!admin) return res.status(403).json({ error: 'Forbidden' });
    const upd = await pool.query(`
      UPDATE gold_ledger SET available_at = NOW()
      WHERE id = $1 AND voided_at IS NULL AND delta > 0 AND (available_at IS NULL OR available_at > NOW())
      RETURNING *
    `, [req.params.entryId]);
    if (!upd.rowCount) return res.status(409).json({ error: 'Эта запись уже доступна или аннулирована' });
    logAudit(admin, 'gold.release', 'gold_ledger', req.params.entryId, { user_id: upd.rows[0].user_id, delta: upd.rows[0].delta, reason: upd.rows[0].reason });
    res.json({ success: true });
  } catch (e) { console.error('Gold release error:', e); res.status(500).json({ error: 'Server error' }); }
});

// Аннулировать начисление (например, золото, накопленное через старые дыры)
app.post('/api/admin/gold/:entryId/void', async (req, res) => {
  try {
    const admin = await adminActor(req);
    if (!admin) return res.status(403).json({ error: 'Forbidden' });
    const note = String(req.body?.note || '').trim().slice(0, 500);
    if (note.length < 5) return res.status(400).json({ error: 'Укажите причину' });
    const entry = await withTransaction(async (client) => {
      const row = (await client.query('SELECT * FROM gold_ledger WHERE id = $1 FOR UPDATE', [req.params.entryId])).rows[0];
      if (!row || row.voided_at) throw { status: 409, msg: 'Запись не найдена или уже аннулирована' };
      // Списания по заявкам отменяются отказом в заявке, а сделки — отзывом сделки
      if (row.delta <= 0 || ['deal', 'order'].includes(row.reason)) {
        throw { status: 400, msg: row.reason === 'deal' ? 'Золото за сделку снимается отзывом сделки' : 'Эту запись нельзя аннулировать вручную' };
      }
      return voidGoldEntry(client, row.id, { actorUserId: admin.id, note });
    });
    logAudit(admin, 'gold.void', 'gold_ledger', entry.id, { user_id: entry.user_id, delta: entry.delta, reason: entry.reason, note });
    res.json({ success: true });
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.msg });
    console.error('Gold void error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/admin/user-orders', async (req, res) => {
  try {
    if (!await isAdminRequest(req)) return res.status(403).json({ error: 'Forbidden' });
    const { userId } = req.body;
    const result = await pool.query(`
      SELECT o.id, o.price, o.currency, o.status, o.created_at, p.title as product_title
      FROM orders o LEFT JOIN products p ON o.product_id = p.id
      WHERE o.user_id = $1 ORDER BY o.created_at DESC
    `, [userId]);
    res.json(result.rows);
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

// =============================================
// API: ШАХМАТКА
// =============================================
const getSalesAmoConfig = () => salesAmoConfig();
const runSalesAmo = () => syncSalesAmo(pool, getSalesAmoConfig());
cron.schedule('* * * * *', () => runSalesAmo().catch(error => console.error('Sales amoCRM:', error.message)));
registerSalesAccess(app, {
  pool, transaction: withTransaction, readCookie, audit: logAudit, pinOk: adminPinOk,
  pinRequired: () => Boolean(process.env.ADMIN_PIN),
  ownerId: () => String(process.env.ADMIN_TELEGRAM_ID || '').trim(),
  findActor: id => findUserByIdentity('telegram', id),
  limitStart: rateLimit(10 * 60 * 1000, 8), limitVerify: rateLimit(10 * 60 * 1000, 25),
  sendCode: (id, code) => notifyUserTelegram(id, `Код входа в кабинет продаж: <b>${code}</b>\nКод действует 10 минут. Введите его только на partnerbuild.ru.`),
});
registerSalesOffice(app, {
  pool, transaction: withTransaction, audit: logAudit, getAmoConfig: getSalesAmoConfig, syncAmo: runSalesAmo,
  createBookingLead: createPreliminaryAmoLead, holdHours: BOOKING_HOLD_HOURS,
  getAmoStatusName: id => amocrmStatusNames[id] || null,
  authorize: req => req.salesAccess?.actor,
});

app.get('/api/projects', requireRegisteredRequest, async (req, res) => {
  try {
    // Риелтор не должен видеть распроданный проект в списке; админу он нужен —
    // чтобы вернуть из архива или посмотреть историю.
    const forAdmin = await isAdminRequest(req);
    if (forAdmin) {
      // Дату отдаём строкой: объект Date сдвинется на часовой пояс и «съест» день.
      // Одноимённая колонка в конце перекрывает ту, что пришла из *.
      const all = await pool.query(
        `SELECT *, to_char(progress_as_of, 'YYYY-MM-DD') AS progress_as_of
         FROM projects ORDER BY COALESCE(is_archived, FALSE), name`
      );
      return res.json(all.rows);
    }
    // Риелтору отдаём только поля, которые реально рисуются в интерфейсе.
    // feed_url сюда не входит: ссылка на выгрузку Profitbase — по сути ключ,
    // по которому кто угодно скачает всю базу квартир застройщика с ценами.
    const result = await pool.query(
      `SELECT id, name, floors, units_per_floor, image_url, developer_name, feed_synced_at,
              construction_progress, construction_stage, completion_date,
              to_char(progress_as_of, 'YYYY-MM-DD') AS progress_as_of
       FROM projects WHERE COALESCE(is_archived, FALSE) = FALSE ORDER BY name`
    );
    res.json(result.rows);
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

// Архивировать / вернуть из архива (админ).
// Архив — правильная замена удалению для распроданного проекта: синхронизация
// прекращается (и перестаёт тратить ресурсы), риелторы проект не видят,
// но сделки, статистика и история броней остаются нетронутыми.
app.post('/api/projects/:id/archive', async (req, res) => {
  try {
    if (!await isAdminRequest(req)) return res.status(403).json({ error: 'Forbidden' });
    const archived = req.body.archived !== false;
    const result = await pool.query(
      `UPDATE projects SET is_archived = $1, archived_at = CASE WHEN $1 THEN NOW() ELSE NULL END
       WHERE id = $2 RETURNING id, name`,
      [archived, req.params.id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Project not found' });
    logAuditFromRequest(req, archived ? 'project.archive' : 'project.unarchive', 'project', req.params.id);
    res.json({ success: true, archived });
  } catch (e) { console.error('Archive project error:', e); res.status(500).json({ error: 'Server error' }); }
});

// Редактирование проекта (название, этажи, кв/этаж)
app.put('/api/projects/:id', async (req, res) => {
  try {
    if (!await isAdminRequest(req)) return res.status(403).json({ error: 'Forbidden' });
    const { name, floors, unitsPerFloor, imageUrl,
            constructionProgress, constructionStage, completionDate, progressAsOf } = req.body;
    const sets = []; const vals = []; let idx = 1;
    if (name) { sets.push(`name = $${idx++}`); vals.push(name); }
    if (floors) { sets.push(`floors = $${idx++}`); vals.push(parseInt(floors)); }
    if (unitsPerFloor) { sets.push(`units_per_floor = $${idx++}`); vals.push(parseInt(unitsPerFloor)); }
    if (imageUrl !== undefined) { sets.push(`image_url = $${idx++}`); vals.push(String(imageUrl || '').trim() || null); }
    if (constructionProgress !== undefined) {
      // Пустое значение — снять шкалу с проекта.
      const raw = String(constructionProgress ?? '').trim();
      const pct = raw === '' ? null : parseInt(raw, 10);
      if (pct !== null && (!Number.isFinite(pct) || pct < 0 || pct > 100)) {
        return res.status(400).json({ error: 'Готовность — от 0 до 100' });
      }
      sets.push(`construction_progress = $${idx++}`); vals.push(pct);
    }
    if (constructionStage !== undefined) { sets.push(`construction_stage = $${idx++}`); vals.push(String(constructionStage || '').trim().slice(0, 60) || null); }
    if (completionDate !== undefined) { sets.push(`completion_date = $${idx++}`); vals.push(String(completionDate || '').trim().slice(0, 40) || null); }
    if (progressAsOf !== undefined) {
      const d = String(progressAsOf || '').trim();
      if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) return res.status(400).json({ error: 'Неверная дата' });
      sets.push(`progress_as_of = $${idx++}`); vals.push(d || null);
    }
    if (sets.length === 0) return res.status(400).json({ error: 'Nothing to update' });
    vals.push(req.params.id);
    await pool.query(`UPDATE projects SET ${sets.join(', ')} WHERE id = $${idx}`, vals);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

// Удаление проекта + его квартиры + бронирования
app.delete('/api/projects/:id', async (req, res) => {
  try {
    if (!await isAdminRequest(req)) return res.status(403).json({ error: 'Forbidden' });
    const pid = req.params.id;

    // Удаление проекта стирает и брони по нему — вместе с закрытыми сделками
    // риелторов, которые формируют их историю продаж и рейтинг за период.
    // Молча уничтожать это нельзя: требуем осознанного подтверждения и
    // подсказываем архив как безопасную альтернативу.
    const dealsRes = await pool.query(
      "SELECT count(*)::int AS c FROM bookings WHERE project_id = $1 AND stage = 'COMPLETE'",
      [pid]
    );
    const completedDeals = dealsRes.rows[0]?.c || 0;
    if (completedDeals > 0 && req.body?.confirmDeleteDeals !== true) {
      return res.status(409).json({
        error: `В проекте ${completedDeals} закрытых сделок. Удаление сотрёт их из истории риелторов и рейтингов за период. Archived — безопаснее: проект скроется и перестанет синхронизироваться, а сделки останутся.`,
        completedDeals,
        canArchive: true,
      });
    }

    await withTransaction(async (client) => {
      await client.query('DELETE FROM bookings WHERE project_id = $1', [pid]);
      await client.query('DELETE FROM units WHERE project_id = $1', [pid]);
      await client.query('DELETE FROM projects WHERE id = $1', [pid]);
    });
    logAuditFromRequest(req, 'project.delete', 'project', pid, { deleted_completed_deals: completedDeals });
    res.json({ success: true, deletedCompletedDeals: completedDeals });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

// Пересинхронизировать проект из сохранённого feed_url
app.post('/api/projects/:id/resync', async (req, res) => {
  try {
    if (!await isAdminRequest(req)) return res.status(403).json({ error: 'Forbidden' });
    const project = (await pool.query('SELECT * FROM projects WHERE id = $1', [req.params.id])).rows[0];
    if (!project) return res.status(404).json({ error: 'Project not found' });
    if (project.local_inventory) return res.status(409).json({ error: 'ЖК использует собственный каталог' });
    if (!project.feed_url) return res.status(400).json({ error: 'No feed_url saved' });
    // Ручной ресинк всегда полный: админ нажимает эту кнопку именно тогда,
    // когда хочет пересобрать шахматку, а не «проверить, не изменилось ли».
    const diag = await syncProjectWithXml(project.id, project.feed_url, { force: true });
    const count = typeof diag === 'object' ? diag.savedCount : diag;
    res.json({ success: true, count, diag });
  } catch (e) { res.status(500).json({ error: 'Resync failed: ' + e.message }); }
});

async function handleProjectUnits(req, res) {
  try {
    const viewer = await resolveDbUser(req.get('x-init-data') || req.body?.initData || '');
    if (!viewer || (!isStaff(viewer) && !(viewer.is_registered && viewer.approval_status === 'approved'))) {
      return res.status(401).json({ error: 'Требуется подтверждённый аккаунт' });
    }
    const adminView = await canManageBookingsRequest(req);
    const result = adminView
      ? await pool.query(`
        SELECT u.*,
               b.buyer_name AS booking_buyer_name,
               b.buyer_phone AS booking_buyer_phone,
               b.created_at AS booking_created_at,
               b.expires_at AS booking_expires_at,
               b.stage AS booking_stage,
               agent.first_name AS booking_agent_name,
               agent.last_name AS booking_agent_last_name,
               agent.phone AS booking_agent_phone,
               agent.company AS booking_agent_company,
               agent.company_type AS booking_agent_company_type
        FROM units u
        LEFT JOIN LATERAL (
          SELECT * FROM bookings WHERE unit_id = u.id AND COALESCE(stage, 'INIT') != 'CANCELLED' ORDER BY created_at DESC LIMIT 1
        ) b ON TRUE
        LEFT JOIN users agent ON b.user_id = agent.id
        WHERE u.project_id = $1
      `, [req.params.projectId])
      : await pool.query('SELECT * FROM units WHERE project_id = $1', [req.params.projectId]);
    res.json(result.rows);
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
}

app.get('/api/units/:projectId', requireRegisteredRequest, handleProjectUnits);
app.post('/api/units/:projectId', handleProjectUnits);

app.post('/api/sync-xml-url', async (req, res) => {
  try {
    if (!await isAdminRequest(req)) return res.status(403).json({ error: 'Forbidden: admin only' });
    const { url, projectId, projectName } = req.body;
    if (!url || !projectId) return res.status(400).json({ error: 'No URL or ProjectID' });
    // Собственный каталог нельзя снова подключить к входящему фиду.
    const changed = await pool.query(
      `INSERT INTO projects (id, name, floors, units_per_floor, feed_url)
       VALUES ($1, $2, 1, 1, $3)
       ON CONFLICT (id) DO UPDATE SET feed_url = $3 WHERE NOT projects.local_inventory`,
      [projectId, projectName || projectId, url]
    );
    if (!changed.rowCount) return res.status(409).json({ error: 'ЖК использует собственный каталог' });
    const diag = await syncProjectWithXml(projectId, url);
    const count = typeof diag === 'object' ? diag.savedCount : diag;
    res.json({ success: true, count, projectId, diag });
  } catch (e) { res.status(500).json({ error: 'Sync failed: ' + e.message }); }
});

// Диагностика: показать структуру фида, не сохраняя
app.post('/api/debug-feed', async (req, res) => {
  try {
    if (!await isAdminRequest(req)) return res.status(403).json({ error: 'Forbidden' });
    const { url } = req.body;
    if (!url) return res.status(400).json({ error: 'No URL' });
    const response = await fetch(url);
    if (!response.ok) return res.status(400).json({ error: `Feed returned ${response.status}` });
    const xmlText = await response.text();
    const parser = new xml2js.Parser({ explicitArray: true, trim: true });
    const result = await parser.parseStringPromise(xmlText);
    const rootKeys = Object.keys(result || {});
    let format = 'unknown'; let itemCount = 0; let sampleItems = [];
    if (result?.['realty-feed']?.offer) {
      const feedType = result['realty-feed'].$?.type || '';
      format = feedType === 'profitbase_xml' ? 'profitbase_xml' : 'yandex';
      itemCount = result['realty-feed'].offer.length;
      sampleItems = result['realty-feed'].offer.slice(0, 3);
    }
    else if (result?.Ads?.Ad) { format = 'avito'; itemCount = result.Ads.Ad.length; sampleItems = result.Ads.Ad.slice(0, 3); }
    else if (result?.feed?.offer) { format = 'cian'; itemCount = result.feed.offer.length; sampleItems = result.feed.offer.slice(0, 3); }
    // Показываем все ключи первого элемента и 3 примера в полном виде
    const firstKeys = sampleItems[0] ? Object.keys(sampleItems[0]) : [];
    // Статистика по статусам
    const allItems = sampleItems.length > 0 ? (result?.['realty-feed']?.offer || result?.Ads?.Ad || result?.feed?.offer || []) : [];
    const statusStats = {};
    for (const item of allItems) {
      const sid = item.status_id?.[0] || item['status-id']?.[0] || 'unknown';
      const sname = item.status?.[0] || item['status-humanized']?.[0] || '';
      const key = `${sid}:${sname}`;
      statusStats[key] = (statusStats[key] || 0) + 1;
    }
    // Секции
    const sectionSet = new Set();
    for (const item of allItems) {
      const sec = item['building-section']?.[0] || item.section?.[0];
      if (sec) sectionSet.add(sec);
    }
    res.json({
      format, rootKeys, itemCount, firstItemKeys: firstKeys,
      samples: sampleItems.map(s => JSON.stringify(s).slice(0, 3000)),
      xmlPreview: xmlText.slice(0, 500),
      statusStats, sections: [...sectionSet],
    });
  } catch (e) { res.status(500).json({ error: 'Debug failed: ' + e.message }); }
});

// Аварийная выдача админки по секрету. Лимит общий на весь сервер, а не на IP:
// при trust proxy адрес берётся из X-Forwarded-For, и подменой заголовка лимит по IP
// обходится. 10 попыток в час с любых адресов — подбор секрета бессмыслен.
const MAKE_ADMIN_MIN_SECRET_LENGTH = 16;
const makeAdminAttempts = { windowStart: 0, count: 0 };

app.post('/api/make-admin', async (req, res) => {
  try {
    const now = Date.now();
    if (now - makeAdminAttempts.windowStart > 3600000) {
      makeAdminAttempts.windowStart = now;
      makeAdminAttempts.count = 0;
    }
    if (++makeAdminAttempts.count > 10) return res.status(429).json({ error: 'Слишком много попыток. Попробуйте через час.' });

    const { telegramId, secret } = req.body;
    const ADMIN_SECRET = process.env.ADMIN_SECRET;
    if (!ADMIN_SECRET || ADMIN_SECRET.length < MAKE_ADMIN_MIN_SECRET_LENGTH) {
      return res.status(503).json({ error: `ADMIN_SECRET не задан или короче ${MAKE_ADMIN_MIN_SECRET_LENGTH} символов` });
    }
    if (!safeEqual(secret, ADMIN_SECRET)) {
      logAudit(null, 'admin.grant_via_secret_failed', 'telegram_id', telegramId ? String(telegramId) : null);
      notifyAdmin(`⚠️ <b>Неудачная попытка получить права администратора</b>\n\nНеверный секрет для Telegram ID ${escapeHtml(telegramId || '—')}.`).catch(() => {});
      return res.status(403).json({ error: 'Wrong secret' });
    }
    if (!telegramId) return res.status(400).json({ error: 'No telegramId' });
    await pool.query('UPDATE users SET is_admin = TRUE WHERE telegram_id = $1', [telegramId]);
    logAudit(null, 'admin.grant_via_secret', 'telegram_id', telegramId);
    notifyAdmin(`🔐 <b>Выданы права администратора</b>\n\nTelegram ID ${escapeHtml(telegramId)} получил админку по секрету.`).catch(() => {});
    res.json({ success: true, message: `User ${telegramId} is now admin` });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

// Список пользователей (админ) — ЗАЩИЩЁН
app.post('/api/admin/users', async (req, res) => {
  try {
    if (!await isAdminRequest(req)) return res.status(403).json({ error: 'Forbidden' });
    // avatar_url отдаём лёгкой ссылкой, а не base64: иначе список из сотен
    // пользователей с фото разрастается до десятков мегабайт JSON
    const result = await pool.query(
      `SELECT id, telegram_id, max_id, platform, username, first_name, last_name, company, company_type, phone,
              is_registered, is_admin, can_manage_bookings, approval_status, balance, gold_balance, xp_points, deals_closed,
              avatar_url,
              created_at
       FROM users ORDER BY created_at DESC`
    );
    res.json(result.rows.map(row => ({ ...row, avatar_url: avatarPath(row) })));
  } catch (e) { console.error('Admin users error:', e); res.status(500).json({ error: 'Server error' }); }
});

// Проверка базы: дубли, чужие права, странные анкеты — для админа перед одобрением.
app.post('/api/admin/users/audit', async (req, res) => {
  try {
    if (!await isAdminRequest(req)) return res.status(403).json({ error: 'Forbidden' });
    res.json(await auditUsers(pool));
  } catch (e) { console.error('Users audit error:', e); res.status(500).json({ error: 'Server error' }); }
});

app.patch('/api/admin/users/:id/roles', async (req, res) => {
  try {
    const adminUser = await resolveDbUser(req.body.initData);
    if (!adminUser?.is_admin || !adminPinOk(req)) return res.status(403).json({ error: 'Forbidden' });
    if (String(req.params.id) === String(adminUser.id) && req.body.is_admin === false) {
      return res.status(400).json({ error: 'Нельзя снять полный админ-доступ у самого себя' });
    }

    const sets = [];
    const vals = [];
    let idx = 1;
    if (typeof req.body.is_admin === 'boolean') {
      sets.push(`is_admin = $${idx++}`);
      vals.push(req.body.is_admin);
    }
    if (typeof req.body.can_manage_bookings === 'boolean') {
      sets.push(`can_manage_bookings = $${idx++}`);
      vals.push(req.body.can_manage_bookings);
    }
    if (!sets.length) return res.status(400).json({ error: 'No roles to update' });

    vals.push(req.params.id);
    const before = await pool.query('SELECT is_admin, can_manage_bookings FROM users WHERE id = $1', [req.params.id]);
    const updated = await pool.query(`UPDATE users SET ${sets.join(', ')} WHERE id = $${idx} RETURNING *`, vals);
    logAudit(adminUser, 'user.roles_change', 'user', req.params.id, { is_admin: req.body.is_admin, can_manage_bookings: req.body.can_manage_bookings });

    // Сообщаем человеку, что ему выдали доступ — сотрудник отдела продаж узнаёт
    // об этом сразу, а не когда случайно заметит шестерёнку в приложении.
    const wasAdmin = !!before.rows[0]?.is_admin;
    const wasManager = !!before.rows[0]?.can_manage_bookings;
    const target = updated.rows[0];
    if (target) {
      if (req.body.is_admin === true && !wasAdmin) {
        notifyUser(target, '🔑 <b>Вам выдан доступ администратора</b>\n\nТеперь в приложении доступна админ-панель: заявки, брони, пользователи и настройки.').catch(() => {});
      } else if (req.body.can_manage_bookings === true && !wasManager && !target.is_admin) {
        notifyUser(target, '🔑 <b>Вам выдан доступ к управлению бронями</b>\n\nТеперь вы можете просматривать и снимать брони в приложении.').catch(() => {});
      }
    }
    res.json({ success: true });
  } catch (e) {
    console.error('Update roles error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

app.delete('/api/admin/users/:id', async (req, res) => {
  try {
    const adminUser = await resolveDbUser(req.body.initData);
    if (!adminUser?.is_admin || !adminPinOk(req)) return res.status(403).json({ error: 'Forbidden' });
    if (String(req.params.id) === String(adminUser.id)) {
      return res.status(400).json({ error: 'Нельзя удалить самого себя' });
    }
    const userId = req.params.id;
    await withTransaction(async (client) => {
      // Освобождаем квартиры из активных бронирований этого пользователя
      const activeBookings = await client.query("SELECT unit_id FROM bookings WHERE user_id = $1 AND COALESCE(stage, 'INIT') != 'CANCELLED'", [userId]);
      for (const b of activeBookings.rows) {
        await client.query("UPDATE units SET status = 'FREE' WHERE id = $1 AND status = 'BOOKED'", [b.unit_id]);
      }
      // Удаляем связанные записи
      await client.query('DELETE FROM user_missions WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM quest_completions WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM bookings WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM orders WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM event_registrations WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM account_link_codes WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM user_identities WHERE user_id = $1', [userId]);
      // Удаляем пользователя
      await client.query('DELETE FROM users WHERE id = $1', [userId]);
    });
    console.log(`🗑 Пользователь id=${userId} удалён (включая бронирования, миссии, заказы)`);
    logAudit(adminUser, 'user.delete', 'user', userId);
    res.json({ success: true });
  } catch (e) { console.error('Delete user error:', e); res.status(500).json({ error: 'Server error' }); }
});

app.post('/api/admin/clear-users', async (req, res) => {
  try {
    if (process.env.ALLOW_CLEAR_USERS !== 'true') return res.status(404).json({ error: 'Not found' });
    if (req.body.confirmation !== 'DELETE_ALL_USERS') return res.status(400).json({ error: 'Confirmation required' });
    const adminUser = await resolveDbUser(req.body.initData);
    if (!adminUser?.is_admin || !adminPinOk(req)) return res.status(403).json({ error: 'Forbidden' });
    const result = await pool.query('DELETE FROM users WHERE id != $1', [adminUser.id]);
    logAudit(adminUser, 'user.clear_all', 'users', null, { deleted: result.rowCount });
    res.json({ success: true, deleted: result.rowCount });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

// Проверка PIN админки. Отвечает, нужен ли PIN вообще и подошёл ли присланный.
// Ограничен по частоте: перебор четырёхзначного PIN за 15 минут невозможен.
app.post('/api/admin/verify-pin', rateLimitByUser(900000, 10), async (req, res) => {
  try {
    const initData = req.body?.initData || req.get('x-init-data') || '';
    const user = await resolveDbUser(typeof initData === 'string' ? initData : '');
    const isPrivileged = !!(user?.is_admin || user?.can_manage_bookings);
    if (!isPrivileged) return res.status(403).json({ error: 'Forbidden' });
    const pinRequired = !!process.env.ADMIN_PIN;
    const ok = adminPinOk(req);
    if (pinRequired && !ok && req.get('x-admin-pin')) {
      logAudit(user, 'admin.pin_failed', 'user', user.id);
    }
    res.json({ pinRequired, ok });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

// Просмотр аудит-лога (админ). Фильтры: action (префикс), actorId, from/to (ISO-дата)
app.post('/api/admin/audit', async (req, res) => {
  try {
    if (!await isAdminRequest(req)) return res.status(403).json({ error: 'Forbidden' });
    const { action, actorId, from, to } = req.body;
    const limit = Math.min(500, Math.max(1, parseInt(req.body.limit, 10) || 100));
    const offset = Math.max(0, parseInt(req.body.offset, 10) || 0);

    const where = [];
    const vals = [];
    let idx = 1;
    if (action) { where.push(`action LIKE $${idx++}`); vals.push(String(action) + '%'); }
    if (actorId) { where.push(`actor_user_id = $${idx++}`); vals.push(parseInt(actorId, 10)); }
    if (from) { where.push(`created_at >= $${idx++}`); vals.push(new Date(from)); }
    if (to) { where.push(`created_at <= $${idx++}`); vals.push(new Date(to)); }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const result = await pool.query(
      `SELECT * FROM audit_log ${whereSql} ORDER BY created_at DESC, id DESC LIMIT $${idx++} OFFSET $${idx}`,
      [...vals, limit, offset]
    );
    res.json(result.rows);
  } catch (e) { console.error('Audit log read error:', e); res.status(500).json({ error: 'Server error' }); }
});

// =============================================
// API: ЛИДЕРБОРД
// =============================================
// Сотрудники застройщика (админ, отдел продаж) в рейтинге не соревнуются:
// их тестовые брони и баллы ставили их в топ, и риелторы видели незнакомое имя.
const LEADERBOARD_NOT_STAFF = 'AND COALESCE(u.is_admin, FALSE) = FALSE AND COALESCE(u.can_manage_bookings, FALSE) = FALSE';

app.get('/api/leaderboard', requireRegisteredRequest, async (req, res) => {
  try {
    // Место в рейтинге решают только продажи: золотые монеты за подтверждённые
    // сделки (минус отозванные). XP, квесты, миссии и траты на призы не влияют.
    const { period } = req.query;
    const since = period === 'month' ? `date_trunc('month', CURRENT_DATE)`
      : period === 'quarter' ? `date_trunc('quarter', CURRENT_DATE)`
      : null;
    const result = await pool.query(`
      SELECT u.id, u.first_name as name, u.last_name, u.company,
        GREATEST(COALESCE(SUM(g.delta), 0), 0)::int as deals
      FROM users u
      LEFT JOIN gold_ledger g ON g.user_id = u.id AND g.voided_at IS NULL
        AND g.reason IN ('deal', 'deal_revoke') ${since ? `AND g.created_at >= ${since}` : ''}
      WHERE u.is_registered = TRUE AND u.approval_status = 'approved'
        AND u.merged_into_user_id IS NULL ${LEADERBOARD_NOT_STAFF}
      GROUP BY u.id
      ORDER BY deals DESC, u.first_name, u.id
      LIMIT 300
    `);
    res.json(result.rows);
  } catch (e) { console.error('Leaderboard error:', e); res.status(500).json({ error: 'Server error' }); }
});

// =============================================
// API: КВЕСТЫ
// =============================================
app.get('/api/quests', requireRegisteredRequest, async (req, res) => {
  try {
    const requestedUserId = req.query.userId;
    const userId = req.authUser?.is_admin && requestedUserId ? requestedUserId : req.authUser?.id;
    if (req.authUser?.is_admin && !requestedUserId) {
      const result = await pool.query('SELECT * FROM quests WHERE is_active = TRUE ORDER BY type');
      return res.json(result.rows.map(q => ({ ...q, isCompleted: false })));
    }
    const result = await pool.query(`
      SELECT q.*, CASE WHEN qc.id IS NOT NULL THEN true ELSE false END as "isCompleted"
      FROM quests q
      LEFT JOIN quest_completions qc ON q.id = qc.quest_id AND qc.user_id = $1 AND DATE(qc.completed_at) = CURRENT_DATE
      WHERE q.is_active = TRUE ORDER BY q.type
    `, [userId]);
    res.json(result.rows);
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

app.post('/api/quests/claim', async (req, res) => {
  const { initData, questId } = req.body;
  try {
    const user = await resolveDbUser(initData);
    if (!user) return res.status(401).json({ error: 'Invalid signature' });
    // Серебро — только подтверждённым партнёрам: иначе любой, кто открыл бота,
    // получал бы его до одобрения заявки.
    if (!user.is_registered || user.approval_status !== 'approved') {
      return res.status(403).json({ error: 'Задания откроются после одобрения заявки' });
    }
    const questRes = await pool.query('SELECT * FROM quests WHERE id = $1 AND is_active = TRUE', [questId]);
    if (questRes.rows.length === 0) return res.status(404).json({ error: 'Quest not found' });
    const quest = questRes.rows[0];
    if (quest.type === 'DEAL') {
      return res.status(400).json({ error: 'Продажа засчитывается автоматически, когда отдел продаж подтвердит сделку' });
    }
    // Проверка «уже сегодня» и запись — под блокировкой строки пользователя:
    // параллельные нажатия раньше проходили проверку одновременно и платили несколько раз.
    await withTransaction(async (client) => {
      await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [user.id]);
      const checkRes = await client.query('SELECT id FROM quest_completions WHERE user_id = $1 AND quest_id = $2 AND DATE(completed_at) = CURRENT_DATE', [user.id, questId]);
      if (checkRes.rows.length > 0) throw { status: 400, msg: 'Квест уже выполнен сегодня' };
      await client.query('INSERT INTO quest_completions (user_id, quest_id) VALUES ($1, $2)', [user.id, questId]);
      // Квест подтверждается нажатием кнопки — поэтому только серебро, даже если
      // в базе по ошибке осталось GOLD.
      await client.query('UPDATE users SET balance = balance + $1, xp_points = xp_points + $2 WHERE id = $3', [quest.reward_amount, quest.reward_xp, user.id]);
    });
    const updatedUser = await pool.query('SELECT * FROM users WHERE id = $1', [user.id]);
    res.json({ success: true, user: updatedUser.rows[0] });
  } catch (e) {
    if (e?.status) return res.status(e.status).json({ error: e.msg });
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/quests', async (req, res) => {
  try {
    if (!await isAdminRequest(req)) return res.status(403).json({ error: 'Forbidden' });
    const { type, title, reward_xp, reward_amount, reward_currency } = req.body;
    if (!type || !title) return res.status(400).json({ error: 'type and title required' });
    await pool.query('INSERT INTO quests (type, title, reward_xp, reward_amount, reward_currency) VALUES ($1, $2, $3, $4, $5)', [type, title, reward_xp || 0, reward_amount || 0, 'SILVER']);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

app.delete('/api/quests/:id', async (req, res) => {
  try {
    if (!await isAdminRequest(req)) return res.status(403).json({ error: 'Forbidden' });
    await pool.query('UPDATE quests SET is_active = FALSE WHERE id = $1', [req.params.id]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

// =============================================
// API: НАСТРОЙКИ ПРИЛОЖЕНИЯ
// =============================================
app.get('/api/settings', async (req, res) => {
  try {
    const result = await pool.query('SELECT key, value FROM app_settings');
    const settings = {};
    for (const row of result.rows) settings[row.key] = row.value;
    res.json(settings);
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

app.post('/api/settings', async (req, res) => {
  try {
    if (!await isAdminRequest(req)) return res.status(403).json({ error: 'Forbidden' });
    const { key, value } = req.body;
    if (!key || value === undefined) return res.status(400).json({ error: 'key and value required' });
    await pool.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()`,
      [key, String(value)]
    );
    logAuditFromRequest(req, 'settings.change', 'setting', key, { value: String(value) });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

// =============================================
// API: СТАТИСТИКА
// =============================================
// Личная статистика партнёра: сколько его сделок подтверждено (stage = COMPLETE)
// по каждому действующему проекту. Брони и чужие продажи сюда не попадают,
// проекты из архива не показываются.
app.get('/api/statistics', requireRegisteredRequest, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT p.id, p.name,
        COUNT(b.id)::int as sales
      FROM projects p
      LEFT JOIN bookings b ON b.project_id = p.id AND b.user_id = $1 AND b.stage = 'COMPLETE'
      WHERE COALESCE(p.is_archived, FALSE) = FALSE
      GROUP BY p.id, p.name ORDER BY p.name
    `, [req.authUser.id]);
    res.json(result.rows);
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

// =============================================
// AmoCRM sync
// =============================================
// Кэш воронок и кастомных полей AmoCRM (заполняется при старте)
let amocrmPipelineCache = { pipelineId: null, statusId: null };
let amocrmStatusNames = {}; // { statusId: 'Название этапа' } — для сверки сделок
let amocrmFieldsCache = {}; // { 'метраж': fieldId, 'этаж': fieldId, ... }
let amocrmDriveUrlCache = null;

const AMOCRM_FILE_UPLOAD_TIMEOUT_MS = parseInt(process.env.AMOCRM_FILE_UPLOAD_TIMEOUT_MS || '20000', 10);

async function fetchWithTimeout(url, options = {}, timeoutMs = AMOCRM_FILE_UPLOAD_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function readJsonResponse(response) {
  const text = await response.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return { raw: text };
  }
}

function safeAmoFileName(file, fallbackPrefix = 'file') {
  const rawName = String(file?.originalname || `${fallbackPrefix}-${Date.now()}`).trim();
  return rawName.replace(/[^\wа-яА-ЯёЁ.\- ()]/g, '_').slice(0, 180) || `${fallbackPrefix}-${Date.now()}`;
}

function isAmoCRMFileUploadEnabled() {
  return process.env.AMOCRM_ATTACH_FILES !== 'false' && DOCUMENT_UPLOAD_ENABLED;
}

function resolveAmoUrl(url, baseUrl) {
  if (!url) return url;
  return /^https?:\/\//i.test(url) ? url : new URL(url, baseUrl).toString();
}

async function getAmoCRMDriveUrl() {
  if (process.env.AMOCRM_DRIVE_URL) return process.env.AMOCRM_DRIVE_URL.replace(/\/$/, '');
  if (amocrmDriveUrlCache) return amocrmDriveUrlCache;

  const AMOCRM_SUBDOMAIN = process.env.AMOCRM_SUBDOMAIN;
  const AMOCRM_TOKEN = process.env.AMOCRM_TOKEN;
  if (!AMOCRM_SUBDOMAIN || !AMOCRM_TOKEN) return null;

  try {
    const response = await fetchWithTimeout(`https://${AMOCRM_SUBDOMAIN}.amocrm.ru/api/v4/account?with=drive_url`, {
      headers: { 'Authorization': `Bearer ${AMOCRM_TOKEN}` },
    });
    const data = await readJsonResponse(response);
    if (response.ok && data.drive_url) {
      amocrmDriveUrlCache = String(data.drive_url).replace(/\/$/, '');
      return amocrmDriveUrlCache;
    }
    console.warn('⚠️ AmoCRM drive_url не получен, используем домен аккаунта:', data);
  } catch (e) {
    console.warn('⚠️ AmoCRM drive_url lookup error:', e.message);
  }

  // Запасной адрес не запоминаем: иначе один сбой при старте ломал загрузку
  // файлов до перезапуска сервера, а настоящий drive_url так и не спрашивался.
  return `https://${AMOCRM_SUBDOMAIN}.amocrm.ru`;
}

async function uploadFileToAmoCRM(file, fallbackPrefix = 'file') {
  const AMOCRM_TOKEN = process.env.AMOCRM_TOKEN;
  if (!AMOCRM_TOKEN || !file?.buffer?.length || !isAmoCRMFileUploadEnabled()) return null;

  const driveUrl = await getAmoCRMDriveUrl();
  if (!driveUrl) return null;

  const fileName = safeAmoFileName(file, fallbackPrefix);
  const contentType = file.mimetype || 'application/octet-stream';
  const sessionResponse = await fetchWithTimeout(`${driveUrl}/v1.0/sessions`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${AMOCRM_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      file_name: fileName,
      file_size: file.buffer.length,
      content_type: contentType,
      with_preview: contentType.startsWith('image/'),
    }),
  });
  const sessionData = await readJsonResponse(sessionResponse);
  if (!sessionResponse.ok || !sessionData.upload_url) {
    const hint = sessionResponse.status === 403
      ? ' У интеграции должен быть включён «Доступ к файлам»; после изменения прав выпустите новый токен.'
      : sessionResponse.status === 401 ? ' Проверьте AMOCRM_TOKEN и срок действия токена.' : '';
    throw new Error(`AmoCRM file session failed: ${sessionResponse.status}.${hint}`);
  }

  let uploadUrl = resolveAmoUrl(sessionData.upload_url, driveUrl);
  const maxPartSize = Number(sessionData.max_part_size) > 0 ? Number(sessionData.max_part_size) : 512 * 1024;
  let uploadedFile = null;

  for (let offset = 0; offset < file.buffer.length; offset += maxPartSize) {
    const chunk = file.buffer.subarray(offset, Math.min(offset + maxPartSize, file.buffer.length));
    const partResponse = await fetchWithTimeout(uploadUrl, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${AMOCRM_TOKEN}`, 'Content-Type': 'application/octet-stream' },
      body: chunk,
    });
    const partData = await readJsonResponse(partResponse);
    if (!partResponse.ok) {
      throw new Error(`AmoCRM file upload failed: ${partResponse.status} ${JSON.stringify(partData)}`);
    }
    if (offset + chunk.length < file.buffer.length && !partData.next_url) {
      throw new Error('AmoCRM file upload: не получен адрес следующей части файла');
    }
    if (partData.next_url) {
      uploadUrl = resolveAmoUrl(partData.next_url, driveUrl);
    }
    if (partData.uuid) {
      uploadedFile = { ...partData, original_name: fileName };
    }
  }

  if (!uploadedFile?.uuid) {
    throw new Error(`AmoCRM file upload did not return uuid for ${fileName}`);
  }
  return uploadedFile;
}

async function addAmoCRMLeadNote(leadId, note) {
  const AMOCRM_SUBDOMAIN = process.env.AMOCRM_SUBDOMAIN;
  const AMOCRM_TOKEN = process.env.AMOCRM_TOKEN;
  if (!AMOCRM_SUBDOMAIN || !AMOCRM_TOKEN || !leadId) return null;

  const response = await fetchWithTimeout(`https://${AMOCRM_SUBDOMAIN}.amocrm.ru/api/v4/leads/${leadId}/notes`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${AMOCRM_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify([note]),
  });
  const data = await readJsonResponse(response);
  if (!response.ok) {
    throw new Error(`AmoCRM note failed: ${response.status} ${JSON.stringify(data)}`);
  }
  return data;
}

async function bindFilesToAmoCRMLead(leadId, files) {
  const AMOCRM_SUBDOMAIN = process.env.AMOCRM_SUBDOMAIN;
  const AMOCRM_TOKEN = process.env.AMOCRM_TOKEN;
  const payload = files.filter(f => f?.uuid).map(f => ({ file_uuid: f.uuid }));
  if (!AMOCRM_SUBDOMAIN || !AMOCRM_TOKEN || !leadId || payload.length === 0) return null;

  const response = await fetchWithTimeout(`https://${AMOCRM_SUBDOMAIN}.amocrm.ru/api/v4/leads/${leadId}/files`, {
    method: 'PUT',
    headers: { 'Authorization': `Bearer ${AMOCRM_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (response.status === 202) return { ok: true };
  const data = await readJsonResponse(response);
  if (!response.ok) {
    throw new Error(`AmoCRM file bind failed: ${response.status} ${JSON.stringify(data)}`);
  }
  return data;
}

async function fetchAmoCRMPipelines() {
  const AMOCRM_SUBDOMAIN = process.env.AMOCRM_SUBDOMAIN;
  const AMOCRM_TOKEN = process.env.AMOCRM_TOKEN;
  if (!AMOCRM_SUBDOMAIN || !AMOCRM_TOKEN) return;
  try {
    const res = await fetch(`https://${AMOCRM_SUBDOMAIN}.amocrm.ru/api/v4/leads/pipelines`, {
      headers: { 'Authorization': `Bearer ${AMOCRM_TOKEN}` }
    });
    if (!res.ok) { console.error('❌ AmoCRM pipelines error:', res.status); return; }
    const data = await res.json();
    const pipelines = data?._embedded?.pipelines || [];
    console.log('📋 AmoCRM воронки:');
    for (const p of pipelines) {
      console.log(`  Воронка: "${p.name}" (ID: ${p.id})`);
      const statuses = p?._embedded?.statuses || [];
      for (const s of statuses) {
        console.log(`    Этап: "${s.name}" (ID: ${s.id})`);
        amocrmStatusNames[s.id] = s.name;
        // Ищем этап "устная бронь" (регистронезависимо)
        if (s.name.toLowerCase().includes('устн') && s.name.toLowerCase().includes('бронь')) {
          amocrmPipelineCache = { pipelineId: p.id, statusId: s.id };
          console.log(`    ✅ Найден этап для бронирования: "${s.name}" (pipeline=${p.id}, status=${s.id})`);
        }
      }
    }
    if (!amocrmPipelineCache.statusId) {
      console.warn('⚠️ Этап "Устная бронь" не найден в AmoCRM. Лиды будут создаваться в дефолтном этапе.');
    }
  } catch (e) { console.error('❌ AmoCRM pipelines fetch error:', e.message); }
}

async function fetchAmoCRMCustomFields() {
  const AMOCRM_SUBDOMAIN = process.env.AMOCRM_SUBDOMAIN;
  const AMOCRM_TOKEN = process.env.AMOCRM_TOKEN;
  if (!AMOCRM_SUBDOMAIN || !AMOCRM_TOKEN) return;
  try {
    const res = await fetch(`https://${AMOCRM_SUBDOMAIN}.amocrm.ru/api/v4/leads/custom_fields?limit=50`, {
      headers: { 'Authorization': `Bearer ${AMOCRM_TOKEN}` }
    });
    if (!res.ok) { console.error('❌ AmoCRM custom fields error:', res.status); return; }
    const data = await res.json();
    const fields = data?._embedded?.custom_fields || [];
    console.log('📋 AmoCRM кастомные поля лида:');
    for (const f of fields) {
      const key = f.name.toLowerCase().trim();
      amocrmFieldsCache[key] = { id: f.id, type: f.type, name: f.name };
      console.log(`  "${f.name}" (ID: ${f.id}, type: ${f.type})`);
    }
  } catch (e) { console.error('❌ AmoCRM fields fetch error:', e.message); }
}

function buildAmoCRMCustomFields(unitData, projectName) {
  const fields = [];
  const fc = amocrmFieldsCache;
  const area = parseFloat(unitData.area) || 0;
  const price = parseInt(unitData.price) || 0;
  const pricePerSqm = area > 0 ? Math.round(price / area * 100) / 100 : 0;

  // Маппинг: название поля в AmoCRM (lowercase) → значение
  const mapping = {
    'метраж': area,
    'метраж, м2': area,
    'площадь': area,
    'этаж': parseInt(unitData.floor) || 0,
    'номер помещения': unitData.number || '',
    'цена за м2': pricePerSqm,
    'цена за м²': pricePerSqm,
    'подъезд': unitData.section || '',
    'секция': unitData.section || '',
    'тип помещения': 'Квартира',
    'дом': projectName || unitData.project_id || '',
    'жк': projectName || '',
    'id помещения': unitData.id || '',
  };

  for (const [key, value] of Object.entries(mapping)) {
    if (fc[key] && value !== '' && value !== 0 && value !== null && value !== undefined) {
      const field = fc[key];
      let fieldValue;
      if (field.type === 'numeric') {
        fieldValue = typeof value === 'number' ? value : parseFloat(value) || 0;
      } else {
        fieldValue = String(value);
      }
      fields.push({ field_id: field.id, values: [{ value: fieldValue }] });
    }
  }
  return fields.length > 0 ? fields : undefined;
}

// Алерт о сбое AmoCRM — не чаще раза в час: при лежащей CRM ретрай-крон
// иначе присылал бы одно и то же сообщение каждые 15 минут по каждой сделке.
let lastAmoCRMAlertAt = 0;
function alertAmoCRMFailure(text) {
  const now = Date.now();
  if (now - lastAmoCRMAlertAt < 3600000) return;
  lastAmoCRMAlertAt = now;
  notifyAdmin(text).catch(() => {});
}

// options.buyer — данные покупателя. Передаются только когда есть его согласие
// (паспорт загружен); в предварительной сделке их нет.
async function syncToAmoCRM(booking, userData = {}, unitData, options = {}) {
  const account = getSalesAmoConfig();
  if (!account.account || !account.token || !booking.id) return null;
  if (booking.amocrm_lead_id) return booking.amocrm_lead_id;

  let saved;
  try {
    saved = await withTransaction(async db => {
      // One outbound creation per booking, including simultaneous passport / retry.
      await db.query("SELECT pg_advisory_xact_lock(hashtext('amo-booking'), $1::int)", [booking.id]);
      const check = await db.query('SELECT stage, amocrm_lead_id FROM bookings WHERE id = $1', [booking.id]);
      const current = check.rows[0];
      if (!current || ['CANCELLED', 'COMPLETE'].includes(current.stage)) return null;
      if (current.amocrm_lead_id) return { id: current.amocrm_lead_id };
      const project = (await db.query('SELECT name, local_inventory FROM projects WHERE id = $1',
        [unitData.project_id || booking.project_id])).rows[0];
      const projectName = project?.name || unitData.project_id || booking.project_id;
      const customFields = buildAmoCRMCustomFields(unitData, projectName);
      const preferredStage = Number(process.env.SALES_AMO_BOOKING_STATUS_ID);
      const pipelineId = project?.local_inventory && account.pipelineId ? account.pipelineId : amocrmPipelineCache.pipelineId;
      const statusId = project?.local_inventory && account.pipelineId && Number.isSafeInteger(preferredStage) && preferredStage > 0
        ? preferredStage : pipelineId === amocrmPipelineCache.pipelineId ? amocrmPipelineCache.statusId : null;
      const agent = { name: userData.first_name || booking.user_name, company: userData.company || booking.user_company,
        phone: userData.phone || booking.user_phone };
      const buyer = options.buyer;
      const contacts = project?.local_inventory ? buildLeadContacts({ agent, buyer }) : [{
        first_name: userData.first_name || '',
        custom_fields_values: [{ field_code: 'PHONE', values: [{ value: userData.phone || '' }] }],
      }];
      const leadData = [{
        name: project?.local_inventory ? buildLeadName({ unit: unitData, projectName, agent, buyer })
          : `Бронь: кв.${unitData.number}, ${unitData.rooms}-к, ${unitData.area}м², эт.${unitData.floor} — ${projectName}`,
        price: project?.local_inventory ? Math.round(Number(unitData.price)) || 0 : parseInt(unitData.price, 10) || 0,
        ...(pipelineId && { pipeline_id: pipelineId }),
        ...(statusId && { status_id: statusId }),
        ...(customFields && { custom_fields_values: customFields }),
        _embedded: { contacts },
      }];
      const response = await fetchWithTimeout(`https://${account.account}.amocrm.ru/api/v4/leads/complex`, {
        method: 'POST', headers: { Authorization: `Bearer ${account.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(leadData), redirect: 'error',
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const result = await response.json();
      const leadId = result?.[0]?.id;
      if (!/^\d+$/.test(String(leadId))) throw new Error('amoCRM не вернула ID сделки');
      const linked = await db.query(
        'UPDATE bookings SET amocrm_lead_id = $1, amocrm_synced = TRUE WHERE id = $2 RETURNING stage',
        [String(leadId), booking.id]
      );
      return { id: leadId, cancelled: linked.rows[0]?.stage === 'CANCELLED' };
    });
  } catch (error) {
    console.error('AmoCRM sync error:', error.message);
    alertAmoCRMFailure(`🚨 <b>Сбой отправки сделки в amoCRM</b>\n\nБронь #${booking.id}. Сделка сохранена в приложении, отправка будет повторена.`);
    return null;
  }
  if (saved?.cancelled) releaseAmoLeads([booking.id], 'cancelled_by_agent')
    .catch(error => console.error('AmoCRM release after create:', error.message));
  return saved?.id || null;
}

// =============================================
// PROFITBASE: бронь квартиры в шахматке застройщика
// =============================================
const profitbase = createProfitbaseClient();
// Проверяем ключ при старте, чтобы ошибка была видна в /api/bot/status сразу, а не при первой брони
if (profitbase.enabled) {
  setTimeout(async () => {
    const ok = await profitbase.ping();
    console.log(ok ? '🏷️ Profitbase: ключ принят' : `⚠️ Profitbase: вход не удался — ${profitbase.status().lastError}`);
  }, 5000);
}
let lastProfitbaseAlertAt = 0;
function alertProfitbaseFailure(text) {
  if (Date.now() - lastProfitbaseAlertAt < 3600000) return;
  lastProfitbaseAlertAt = Date.now();
  notifyAdmin(text).catch(() => {});
}

// Ставит квартиру брони в BOOKED в Profitbase. Ошибка не мешает брони:
// флаг profitbase_reserved останется FALSE, и крон повторит попытку.
async function reserveInProfitbase(bookingId) {
  if (!profitbase.enabled) return false;
  const row = (await pool.query(
    `SELECT b.id, b.unit_id, b.stage, b.profitbase_reserved, un.status AS unit_status, un.number AS unit_number, b.project_id,
            b.buyer_name, b.buyer_phone, b.user_name, b.user_phone, b.user_company,
            u.first_name, u.last_name, u.company, u.company_type, u.phone
     FROM bookings b LEFT JOIN units un ON un.id = b.unit_id LEFT JOIN users u ON u.id = b.user_id
     WHERE b.id = $1 AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.id = b.project_id AND p.local_inventory)`, [bookingId])).rows[0];
  if (!row || row.profitbase_reserved) return !!row?.profitbase_reserved;
  if (['CANCELLED', 'COMPLETE'].includes(row.stage || 'INIT') || row.unit_status === 'SOLD') return false;
  try {
    await profitbase.reserve(row.unit_id);
    await pool.query('UPDATE bookings SET profitbase_reserved = TRUE WHERE id = $1', [row.id]);
    logAudit(null, 'booking.profitbase_reserved', 'booking', row.id, { unit_id: row.unit_id });
    console.log(`🏷️ Profitbase: кв. ${row.unit_number || row.unit_id} забронирована (бронь #${row.id})`);
    return true;
  } catch (e) {
    console.error(`Profitbase reserve error (booking #${row.id}):`, e.message);
    alertProfitbaseFailure(`🚨 <b>Квартира не забронирована в Profitbase</b>\n\nБронь #${row.id}, кв. ${escapeHtml(row.unit_number || row.unit_id)} (${escapeHtml(row.project_id || '')}).\n${escapeHtml(e.message)}\n\nПриложение повторит попытку через 15 минут. Пока в Profitbase квартира выглядит свободной.`);
    return false;
  }
}

// Бронь снята или истекла — возвращаем квартиру в продажу в Profitbase.
// Проданную застройщиком не трогаем.
async function releaseInProfitbase(bookingIds) {
  if (!profitbase.enabled || !bookingIds?.length) return;
  const rows = (await pool.query(
    `SELECT b.id, b.unit_id, un.status AS unit_status, un.number AS unit_number
     FROM bookings b LEFT JOIN units un ON un.id = b.unit_id
     WHERE b.id = ANY($1::int[]) AND b.profitbase_reserved = TRUE
       AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.id = b.project_id AND p.local_inventory)`, [bookingIds])).rows;
  for (const row of rows) {
    try {
      if (row.unit_status !== 'SOLD') {
        await profitbase.release(row.unit_id);
      }
      await pool.query('UPDATE bookings SET profitbase_reserved = FALSE, profitbase_fields_ok = FALSE WHERE id = $1', [row.id]);
      logAudit(null, 'booking.profitbase_released', 'booking', row.id, { unit_id: row.unit_id, skipped_sold: row.unit_status === 'SOLD' });
    } catch (e) {
      console.error(`Profitbase release error (booking #${row.id}):`, e.message);
      alertProfitbaseFailure(`🚨 <b>Квартира не освобождена в Profitbase</b>\n\nБронь #${row.id} снята, но кв. ${escapeHtml(row.unit_number || row.unit_id)} в Profitbase осталась в брони: ${escapeHtml(e.message)}\nВерните её в продажу вручную.`);
    }
  }
}

async function releaseBookingsOutside(bookingIds, reason) {
  releaseAmoLeads(bookingIds, reason).catch(e => console.error('AmoCRM release error:', e.message));
  releaseInProfitbase(bookingIds).catch(e => console.error('Profitbase release error:', e.message));
}

// Предварительная сделка в amoCRM в момент брони: отдел продаж застройщика сразу
// видит, что квартира занята. Без данных покупателя — они придут с паспортом.
// Ошибка не мешает брони: недосозданный лид подхватит ретрай-крон.
async function createPreliminaryAmoLead(bookingId, buyer) {
  if (!process.env.AMOCRM_SUBDOMAIN || !process.env.AMOCRM_TOKEN) return null;
  const booking = (await pool.query('SELECT * FROM bookings WHERE id = $1', [bookingId])).rows[0];
  if (!booking || booking.amocrm_lead_id || ['CANCELLED', 'COMPLETE'].includes(booking.stage)) return booking?.amocrm_lead_id || null;
  const user = (await pool.query('SELECT * FROM users WHERE id = $1', [booking.user_id])).rows[0] || {};
  const unit = (await pool.query('SELECT * FROM units WHERE id = $1', [booking.unit_id])).rows[0] || { id: booking.unit_id, project_id: booking.project_id };
  // Застройщик уже продал квартиру — предварительная сделка только запутает отдел продаж
  if (unit.status === 'SOLD') return null;
  const leadId = await syncToAmoCRM(booking, user, unit, { buyer });
  if (!leadId) return null;
  let projectName = unit.project_id || booking.project_id;
  try {
    const pr = await pool.query('SELECT name FROM projects WHERE id = $1', [booking.project_id]);
    if (pr.rows[0]?.name) projectName = pr.rows[0].name;
  } catch {}
  await attachNoteToAmoCRM(leadId, preliminaryLeadNote({
    unit, projectName,
    agent: { name: user.first_name || booking.user_name, company: user.company || booking.user_company, phone: user.phone || booking.user_phone },
    expiresAt: booking.expires_at,
  }), [], 'booking');
  logAudit(null, 'booking.amocrm_preliminary_lead', 'booking', bookingId, { lead_id: String(leadId) });
  return leadId;
}

// Бронь снята или истекла: пишем в сделку и закрываем её как «не реализовано»,
// чтобы отдел продаж не считал квартиру занятой.
async function releaseAmoLeads(bookingIds, reason) {
  const AMOCRM_SUBDOMAIN = process.env.AMOCRM_SUBDOMAIN;
  const AMOCRM_TOKEN = process.env.AMOCRM_TOKEN;
  if (!AMOCRM_SUBDOMAIN || !AMOCRM_TOKEN || !bookingIds?.length) return;
  const rows = (await pool.query(
    `SELECT b.id, b.amocrm_lead_id FROM bookings b LEFT JOIN projects p ON p.id = b.project_id
     WHERE b.id = ANY($1::int[]) AND b.amocrm_lead_id IS NOT NULL AND NOT COALESCE(p.local_inventory, FALSE)`,
    [bookingIds]
  )).rows;
  for (const row of rows) {
    try {
      await addAmoCRMLeadNote(row.amocrm_lead_id, { note_type: 'common', params: { text: releasedLeadNote({ reason }) } });
      if (isCloseReleasedEnabled()) {
        const r = await fetchWithTimeout(`https://${AMOCRM_SUBDOMAIN}.amocrm.ru/api/v4/leads/${row.amocrm_lead_id}`, {
          method: 'PATCH',
          headers: { 'Authorization': `Bearer ${AMOCRM_TOKEN}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ status_id: AMO_STATUS_CLOSED_LOST }),
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
      }
      logAudit(null, 'booking.amocrm_released', 'booking', row.id, { lead_id: String(row.amocrm_lead_id), reason });
    } catch (e) {
      console.error(`AmoCRM release error (booking #${row.id}):`, e.message);
      alertAmoCRMFailure(`🚨 <b>Не удалось закрыть сделку в amoCRM</b>\n\nБронь #${row.id} снята (${escapeHtml(reason)}), но лид ${escapeHtml(row.amocrm_lead_id)} у застройщика остался открытым: ${escapeHtml(e.message)}.\nЗакройте его вручную, иначе отдел продаж будет считать квартиру занятой.`);
    }
  }
}

// Прикрепить примечание и файлы к лиду в AmoCRM.
// Ошибки по файлам не блокируют бронь: почта остаётся резервным каналом.
// Файл, не дошедший до лида, раньше оставался только в логе: менеджер видел
// заявку с подписью «Паспорт: фото.jpg», а самого фото не было. Теперь админ
// получает причину по каждой сделке — это редкое событие, а не поток.
function alertAmoCRMFilesLost(leadId, fileList, reasons) {
  const names = fileList.map(f => f?.originalname || 'файл').join(', ');
  notifyAdmin(
    `🚨 <b>Файл не прикрепился к лиду amoCRM</b>\n\nЛид: ${escapeHtml(leadId)}\nФайлы: ${escapeHtml(names)}\n\n` +
    `${escapeHtml(reasons.join('\n').slice(0, 1500))}`
  ).catch(() => {});
}

async function attachNoteToAmoCRM(leadId, text, files = [], fallbackPrefix = 'document') {
  const AMOCRM_SUBDOMAIN = process.env.AMOCRM_SUBDOMAIN;
  const AMOCRM_TOKEN = process.env.AMOCRM_TOKEN;
  if (!AMOCRM_SUBDOMAIN || !AMOCRM_TOKEN || !leadId) return;
  const fileList = Array.isArray(files) ? files.filter(Boolean) : (files ? [files] : []);
  const problems = [];
  try {
    // Сбой текстового примечания не должен отменять передачу самого паспорта.
    try {
      await addAmoCRMLeadNote(leadId, { note_type: 'common', params: { text } });
      console.log(`📎 AmoCRM: примечание добавлено к лиду ${leadId}`);
    } catch (e) {
      console.error('AmoCRM text note error:', e.message);
      problems.push(`текстовое примечание: ${e.message}`);
    }

    if (!fileList.length) return;
    if (!isAmoCRMFileUploadEnabled()) {
      alertAmoCRMFilesLost(leadId, fileList, ['Прикрепление файлов выключено переменной AMOCRM_ATTACH_FILES=false или ENABLE_DOCUMENT_UPLOAD=false.']);
      return;
    }

    const uploadedFiles = [];
    for (const file of fileList) {
      try {
        const uploaded = await uploadFileToAmoCRM(file, fallbackPrefix);
        if (uploaded?.uuid) uploadedFiles.push(uploaded);
        else problems.push(`${file?.originalname || 'файл'}: пустой файл или нет AMOCRM_TOKEN`);
      } catch (e) {
        console.error(`AmoCRM file upload error (${file?.originalname || 'file'}):`, e.message);
        problems.push(`${file?.originalname || 'файл'}: ${e.name === 'AbortError' ? 'amoCRM не ответила за отведённое время' : e.message}`);
      }
    }

    if (!uploadedFiles.length) {
      alertAmoCRMFilesLost(leadId, fileList, problems);
      return;
    }

    try {
      await bindFilesToAmoCRMLead(leadId, uploadedFiles);
    } catch (e) {
      console.error('AmoCRM file bind error:', e.message);
      problems.push(`привязка к лиду: ${e.message}`);
    }

    for (const file of uploadedFiles) {
      try {
        await addAmoCRMLeadNote(leadId, {
          note_type: 'attachment',
          params: {
            file_uuid: file.uuid,
            ...(file.version_uuid && { version_uuid: file.version_uuid }),
            file_name: file.original_name || file.name || fallbackPrefix,
          },
        });
        console.log(`📎 AmoCRM: файл прикреплён к лиду ${leadId}: ${file.original_name || file.name || file.uuid}`);
      } catch (e) {
        console.error(`AmoCRM attachment note error (${file.uuid}):`, e.message);
        problems.push(`примечание с файлом: ${e.message}`);
      }
    }
    if (problems.length) alertAmoCRMFilesLost(leadId, fileList, problems);
  } catch (e) {
    console.error('AmoCRM note error:', e.message);
    if (fileList.length) alertAmoCRMFilesLost(leadId, fileList, [...problems, `примечание: ${e.message}`]);
  }
}

// =============================================
// API: СОБЫТИЯ (Календарь)
// =============================================

// Список событий (публичный, с учётом регистрации юзера)
app.post('/api/events/list', async (req, res) => {
  try {
    const { initData } = req.body || {};
    let userId = null;
    if (initData) {
      const dbUser = await resolveDbUser(initData);
      if (dbUser) userId = dbUser.id;
    }
    let result;
    if (userId) {
      // Показываем: все публичные + приватные, на которые пользователь приглашён
      result = await pool.query(`
        SELECT e.*, (SELECT COUNT(*) FROM event_registrations WHERE event_id = e.id)::int as spots_taken,
          EXISTS(SELECT 1 FROM event_registrations WHERE event_id = e.id AND user_id = $1) as is_registered
        FROM events e
        WHERE e.is_private = FALSE
           OR EXISTS(SELECT 1 FROM event_invitations WHERE event_id = e.id AND user_id = $1)
        ORDER BY e.date ASC, e.time ASC
      `, [userId]);
    } else {
      result = await pool.query(`
        SELECT e.*, (SELECT COUNT(*) FROM event_registrations WHERE event_id = e.id)::int as spots_taken,
          false as is_registered
        FROM events e WHERE e.is_private = FALSE ORDER BY e.date ASC, e.time ASC
      `);
    }
    res.json(result.rows);
  } catch (e) { console.error('Events list error:', e); res.status(500).json({ error: 'Server error' }); }
});

// Создать событие (админ)
app.post('/api/events', async (req, res) => {
  try {
    if (!await isAdminRequest(req)) return res.status(403).json({ error: 'Forbidden' });
    const { title, description, date, time, type, spots_total, is_private, rsvp_deadline, invited_user_ids } = req.body;
    if (!title || !date) return res.status(400).json({ error: 'title and date required' });
    const eventRes = await pool.query(
      'INSERT INTO events (title, description, date, time, type, spots_total, is_private, rsvp_deadline) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
      [title, description || '', date, time || '10:00', type || 'TOUR', spots_total || 30, is_private || false, rsvp_deadline || null]);
    const eventId = eventRes.rows[0].id;
    // Добавляем приглашения для приватного события
    if (is_private && Array.isArray(invited_user_ids) && invited_user_ids.length > 0) {
      for (const uid of invited_user_ids) {
        await pool.query('INSERT INTO event_invitations (event_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [eventId, uid]);
      }
    }
    const recipientsRes = !MARKETING_BROADCASTS_ENABLED
      ? { rows: [] }
      : is_private
      ? await pool.query(
          `SELECT telegram_id, max_id, platform FROM users
           WHERE id = ANY($1::int[]) AND is_registered = TRUE AND approval_status = 'approved'
             AND marketing_consent = TRUE`,
          [Array.isArray(invited_user_ids) ? invited_user_ids : []]
        )
      : await pool.query(
          `SELECT telegram_id, max_id, platform FROM users
           WHERE is_registered = TRUE AND approval_status = 'approved'
             AND marketing_consent = TRUE`
        );
    const eventDate = new Date(date).toLocaleDateString('ru-RU');
    const eventText = `📅 <b>Новое событие</b>\n\n<b>${title}</b>\n${description ? `${description}\n` : ''}📍 ${eventDate}${time ? ` в ${time}` : ''}\n👥 Мест: ${spots_total || 30}`;
    // Рассылка идёт в фоне с паузами — ответ админу не ждёт её завершения
    notifyUsersQueued(recipientsRes.rows, eventText, getAppOpenKeyboard(), `событие «${title}»`).catch(() => {});
    res.json({ success: true, eventId, recipients: recipientsRes.rows.length });
  } catch (e) { console.error('Create event error:', e); res.status(500).json({ error: 'Server error' }); }
});

// Редактировать событие (админ)
app.put('/api/events/:id', async (req, res) => {
  try {
    if (!await isAdminRequest(req)) return res.status(403).json({ error: 'Forbidden' });
    const { title, description, date, time, type, spots_total, is_private, rsvp_deadline, invited_user_ids } = req.body;
    await pool.query('UPDATE events SET title=$1, description=$2, date=$3, time=$4, type=$5, spots_total=$6, is_private=$7, rsvp_deadline=$8 WHERE id=$9',
      [title, description, date, time, type, spots_total, is_private || false, rsvp_deadline || null, req.params.id]);
    // Обновляем приглашения
    if (is_private && Array.isArray(invited_user_ids)) {
      await pool.query('DELETE FROM event_invitations WHERE event_id = $1', [req.params.id]);
      for (const uid of invited_user_ids) {
        await pool.query('INSERT INTO event_invitations (event_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [req.params.id, uid]);
      }
    }
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

// Удалить событие (админ)
app.delete('/api/events/:id', async (req, res) => {
  try {
    if (!await isAdminRequest(req)) return res.status(403).json({ error: 'Forbidden' });
    await pool.query('DELETE FROM events WHERE id = $1', [req.params.id]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

// Записаться на событие
app.post('/api/events/:id/register', async (req, res) => {
  try {
    const dbUser = await resolveDbUser(req.body.initData);
    if (!dbUser) return res.status(401).json({ error: 'Invalid signature' });
    const result = await withTransaction(async (client) => {
      const eventRes = await client.query('SELECT * FROM events WHERE id = $1 FOR UPDATE', [req.params.id]);
      if (eventRes.rows.length === 0) throw { status: 404, msg: 'Event not found' };
      const event = eventRes.rows[0];
      if (event.rsvp_deadline && new Date() > new Date(event.rsvp_deadline)) {
        throw { status: 400, msg: 'Время регистрации истекло' };
      }
      if (event.is_private) {
        const inviteRes = await client.query('SELECT 1 FROM event_invitations WHERE event_id = $1 AND user_id = $2', [event.id, dbUser.id]);
        if (inviteRes.rows.length === 0) throw { status: 403, msg: 'Это закрытое событие' };
      }
      const existingRes = await client.query('SELECT 1 FROM event_registrations WHERE event_id = $1 AND user_id = $2', [event.id, dbUser.id]);
      if (existingRes.rows.length > 0) return { event, created: false };
      const countRes = await client.query('SELECT COUNT(*) FROM event_registrations WHERE event_id = $1', [event.id]);
      if (parseInt(countRes.rows[0].count) >= event.spots_total) throw { status: 400, msg: 'Мест нет' };
      await client.query('INSERT INTO event_registrations (event_id, user_id) VALUES ($1, $2)', [event.id, dbUser.id]);
      return { event, created: true };
    });
    if (result.created) {
      notifyUser(dbUser, `✅ Вы записаны на <b>${result.event.title}</b>!\n📅 ${result.event.date} в ${result.event.time || ''}`);
    }
    res.json({ success: true, alreadyRegistered: !result.created });
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.msg });
    console.error('Event register error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// Отменить участие в событии
app.post('/api/events/:id/unregister', async (req, res) => {
  try {
    const dbUser = await resolveDbUser(req.body.initData);
    if (!dbUser) return res.status(401).json({ error: 'Invalid signature' });
    await pool.query('DELETE FROM event_registrations WHERE event_id = $1 AND user_id = $2', [req.params.id, dbUser.id]);
    res.json({ success: true });
  } catch (e) { console.error('Event unregister error:', e); res.status(500).json({ error: 'Server error' }); }
});

// =============================================
// API: ИПОТЕЧНЫЕ ПРОГРАММЫ
// =============================================

// Список активных программ (публичный)
app.get('/api/mortgage-programs', requireRegisteredRequest, async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM mortgage_programs WHERE is_active = TRUE ORDER BY rate ASC');
    res.json(result.rows);
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

// Создать программу (админ)
app.post('/api/mortgage-programs', async (req, res) => {
  try {
    if (!await isAdminRequest(req)) return res.status(403).json({ error: 'Forbidden' });
    const { name, rate, min_payment, max_term, description } = req.body;
    if (!name || !rate) return res.status(400).json({ error: 'name and rate required' });
    await pool.query('INSERT INTO mortgage_programs (name, rate, min_payment, max_term, description) VALUES ($1,$2,$3,$4,$5)',
      [name, rate, min_payment || 10, max_term || 30, description || '']);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

// Редактировать программу (админ)
app.put('/api/mortgage-programs/:id', async (req, res) => {
  try {
    if (!await isAdminRequest(req)) return res.status(403).json({ error: 'Forbidden' });
    const { name, rate, min_payment, max_term, description } = req.body;
    await pool.query('UPDATE mortgage_programs SET name=$1, rate=$2, min_payment=$3, max_term=$4, description=$5 WHERE id=$6',
      [name, rate, min_payment, max_term, description, req.params.id]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

// Удалить программу (админ)
app.delete('/api/mortgage-programs/:id', async (req, res) => {
  try {
    if (!await isAdminRequest(req)) return res.status(403).json({ error: 'Forbidden' });
    await pool.query('UPDATE mortgage_programs SET is_active = FALSE WHERE id = $1', [req.params.id]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

// =============================================
// МИССИИ — автоматическая проверка и начисление
// =============================================

// Инициализировать записи user_missions для пользователя (если ещё нет)
async function ensureUserMissions(userId) {
  await pool.query(`
    INSERT INTO user_missions (user_id, mission_id, progress, completed, rewarded)
    SELECT $1, m.id, 0, FALSE, FALSE FROM missions m
    WHERE NOT EXISTS (SELECT 1 FROM user_missions um WHERE um.user_id = $1 AND um.mission_id = m.id)
  `, [userId]);
}

// Проверить и обновить прогресс миссий + начислить награды
// Золото дают только миссии, прогресс которых считается по подтверждённым сделкам.
const GOLD_MISSION_CODES = new Set(['all_projects']);

async function checkMissions(userId, trigger) {
  try {
    await ensureUserMissions(userId);
    const missions = await pool.query('SELECT * FROM missions');
    const userMissions = await pool.query('SELECT * FROM user_missions WHERE user_id = $1', [userId]);
    const umMap = {};
    userMissions.rows.forEach(um => { umMap[um.mission_id] = um; });

    const rewards = []; // {mission, amount, currency}

    for (const m of missions.rows) {
      const um = umMap[m.id];
      if (!um || um.completed) continue;

      let newProgress = um.progress;

      // --- Вычисляем прогресс для каждого типа миссии ---
      if (['first_booking', 'bookings_5', 'bookings_10', 'bookings_25'].includes(m.code) && (trigger === 'booking' || trigger === 'init')) {
        const countRes = await pool.query("SELECT count(*) FROM bookings WHERE user_id = $1 AND COALESCE(stage, 'INIT') != 'CANCELLED'", [userId]);
        newProgress = parseInt(countRes.rows[0].count);
      }

      if (m.code === 'multi_project' && (trigger === 'booking' || trigger === 'init')) {
        const projRes = await pool.query("SELECT count(DISTINCT project_id) FROM bookings WHERE user_id = $1 AND COALESCE(stage, 'INIT') != 'CANCELLED'", [userId]);
        newProgress = parseInt(projRes.rows[0].count);
      }

      // Покоритель всех ЖК — считаются только подтверждённые сделки
      if (m.code === 'all_projects' && (trigger === 'booking' || trigger === 'init')) {
        const dealRes = await pool.query("SELECT count(DISTINCT project_id) FROM bookings WHERE user_id = $1 AND stage = 'COMPLETE'", [userId]);
        newProgress = parseInt(dealRes.rows[0].count);
      }

      if (['login_streak_7', 'login_streak_30'].includes(m.code) && (trigger === 'login' || trigger === 'init')) {
        const streakRes = await pool.query('SELECT login_streak FROM users WHERE id = $1', [userId]);
        newProgress = parseInt(streakRes.rows[0]?.login_streak || 0);
      }

      // --- Обновляем прогресс ---
      if (newProgress !== um.progress) {
        await pool.query('UPDATE user_missions SET progress = $1 WHERE user_id = $2 AND mission_id = $3', [newProgress, userId, m.id]);
      }

      // --- Если достиг цели — завершить и начислить ---
      if (newProgress >= m.target_count && !um.completed) {
        // Отметка и награда — одной транзакцией, и награду даёт только тот, кто отметку
        // поставил: два одновременных триггера (вход и бронь) раньше платили дважды.
        const currency = m.reward_currency === 'GOLD' && GOLD_MISSION_CODES.has(m.code) ? 'GOLD' : 'SILVER';
        const won = await withTransaction(async (client) => {
          const mark = await client.query(
            'UPDATE user_missions SET completed = TRUE, completed_at = NOW(), rewarded = TRUE, progress = $1 WHERE user_id = $2 AND mission_id = $3 AND completed = FALSE RETURNING id',
            [newProgress, userId, m.id]
          );
          if (!mark.rowCount) return false;
          if (currency === 'GOLD') {
            await addGold(client, { userId, delta: m.reward_amount, reason: 'mission', missionCode: m.code, note: m.title, hold: true });
          } else {
            await client.query('UPDATE users SET balance = balance + $1 WHERE id = $2', [m.reward_amount, userId]);
          }
          return true;
        });
        if (!won) continue;
        rewards.push({ code: m.code, title: m.title, amount: m.reward_amount, currency });
        console.log(`🏆 Миссия "${m.title}" выполнена! User=${userId}, +${m.reward_amount} ${currency}`);
      }
    }
    return rewards;
  } catch (e) {
    console.error('checkMissions error:', e);
    return [];
  }
}

// API: Получить миссии пользователя с прогрессом
app.post('/api/missions', async (req, res) => {
  try {
    const { initData } = req.body;
    const dbUser = await resolveDbUser(initData);
    if (!dbUser) return res.status(401).json({ error: 'Invalid signature' });
    const userId = dbUser.id;

    await ensureUserMissions(userId);
    const result = await pool.query(`
      SELECT m.id, m.code, m.title, m.description, m.reward_amount, m.reward_currency,
             m.target_count, m.category, m.icon, m.sort_order,
             um.progress, um.completed, um.completed_at
      FROM missions m
      LEFT JOIN user_missions um ON um.mission_id = m.id AND um.user_id = $1
      ORDER BY m.sort_order
    `, [userId]);
    res.json(result.rows);
  } catch (e) {
    console.error('Missions error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// =============================================
// БРОНИРОВАНИЕ (с транзакцией + уникальность)
// =============================================

// Шаг 0: Создать бронь (с FOR UPDATE + проверка уникальности)
app.post('/api/bookings', rateLimitByUser(900000, 20), async (req, res) => {
  const { initData, unitId, projectId } = req.body;
  // ФИО и телефон покупателя вводит риелтор. Раньше форма их собирала, но не
  // отправляла — и застройщик получал паспорт с «Покупатель: —».
  const buyerName = String(req.body?.buyerName || '').trim().slice(0, 200) || null;
  const buyerPhone = String(req.body?.buyerPhone || '').trim().slice(0, 40) || null;
  try {
    const user = await resolveDbUser(initData);
    if (!user) return res.status(401).json({ error: 'Invalid signature' });
    if (!user.is_registered) return res.status(400).json({ error: 'Сначала зарегистрируйтесь' });
    if (user.approval_status !== 'approved' && !isStaff(user)) {
      return res.status(403).json({ error: 'Бронирование откроется после одобрения заявки' });
    }
    if (BOOKING_REQUIRES_PASSPORT) {
      return res.status(409).json({
        error: 'Бронь оформляется после загрузки паспорта: отправьте покупателю ссылку',
        code: 'passport_required',
      });
    }

    // Освежаем фид перед бронью, но не делаем его доступность условием работы.
    // Если фид застройщика лежит — раньше риелтор вообще не мог забронировать;
    // теперь бронируем по данным из базы. От двойной брони защищает не фид,
    // а блокировка строки и уникальный индекс ниже.
    const freshFeed = await refreshFeedBeforeBooking(unitId, projectId);
    if (!freshFeed.ok && freshFeed.status === 404) {
      return res.status(404).json({ error: freshFeed.msg || 'Квартира не найдена' });
    }
    const feedStale = !freshFeed.ok;
    if (feedStale) {
      console.warn(`⚠️ Бронирование по неактуальному фиду: unit=${unitId}, причина: ${freshFeed.msg}`);
    }

    const result = await withTransaction(async (client) => {
      // Блокируем строку квартиры
      const unitRes = await client.query('SELECT * FROM units WHERE id = $1 FOR UPDATE', [unitId]);
      if (unitRes.rows.length === 0) throw { status: 404, msg: 'Unit not found' };
      const unit = unitRes.rows[0];
      if (unit.status !== 'FREE') throw { status: 400, msg: 'Квартира уже забронирована или продана' };
      // Проверка: нет ли активного бронирования
      const existing = await client.query("SELECT id FROM bookings WHERE unit_id = $1 AND COALESCE(stage, 'INIT') != 'CANCELLED'", [unitId]);
      if (existing.rows.length > 0) throw { status: 400, msg: 'На эту квартиру уже есть активное бронирование' };
      const bookingRes = await client.query(
        `INSERT INTO bookings (user_id, unit_id, project_id, user_phone, user_name, user_company, stage, expires_at, buyer_name, buyer_phone)
         VALUES ($1, $2, $3, $4, $5, $6, 'INIT', NOW() + ($7::int * INTERVAL '1 hour'), $8, $9) RETURNING *`,
        [user.id, unitId, unit.project_id || projectId, user.phone, user.first_name, user.company, BOOKING_HOLD_HOURS, buyerName, buyerPhone]
      );
      await client.query("UPDATE units SET status = 'BOOKED' WHERE id = $1", [unitId]);
      return { success: true, bookingId: bookingRes.rows[0].id, expiresAt: bookingRes.rows[0].expires_at, feedStale };
    });
    // Автопроверка миссий (асинхронно, не блокирует ответ)
    checkMissions(user.id, 'booking').then(rewards => {
      if (rewards.length > 0) console.log(`🎯 Миссии после бронирования user=${user.id}:`, rewards.map(r => r.title).join(', '));
    });
    logAudit(user, 'booking.create', 'booking', result.bookingId, { unit_id: unitId, project_id: projectId });
    // Застройщик видит бронь сразу, а не после паспорта (асинхронно, бронь не ждёт CRM)
    if (isLeadOnBookingEnabled()) {
      createPreliminaryAmoLead(result.bookingId).catch(e => console.error('AmoCRM preliminary lead error:', e.message));
    }
    res.json(result);
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.msg });
    if (e.code === '23505' && e.constraint === 'idx_bookings_one_active_per_unit') {
      return res.status(409).json({ error: 'На эту квартиру уже есть активное бронирование' });
    }
    console.error('Booking error:', e);
    res.status(500).json({ error: 'Booking error' });
  }
});

// =============================================
// СОГЛАСИЕ ПОКУПАТЕЛЯ
// =============================================
// Паспорт покупателя — персональные данные третьего лица, и риелтор не может
// дать согласие за него. Поэтому согласие берётся у самого покупателя по
// одноразовой ссылке: он её открывает, читает, подтверждает и загружает документ.
// Файл, как и прежде, нигде не сохраняется — проходит через память и уходит
// в системы застройщика (его почта и его amoCRM).

// Стандартный текст согласия покупателя (152-ФЗ, ст. 9). Застройщик и квартира
// показываются на странице над текстом, поэтому здесь они названы описательно.
// Окончательную формулировку даёт юрист — меняется в админке, вкладка «Ипотека».
const DEFAULT_BUYER_CONSENT_TEXT = [
  'Я, действуя свободно, своей волей и в своём интересе, даю согласие застройщику, указанному выше, на обработку моих персональных данных.',
  'Состав данных: фамилия, имя, отчество; номер телефона; данные и изображение паспорта гражданина РФ (серия, номер, кем и когда выдан, дата и место рождения, адрес регистрации).',
  'Цель обработки: бронирование выбранной квартиры, подготовка и заключение договора на её приобретение, связь со мной по вопросам сделки.',
  'Действия с данными: сбор, запись, систематизация, хранение, уточнение, использование, передача уполномоченным сотрудникам застройщика и в его CRM-систему, обезличивание, блокирование, удаление и уничтожение — с использованием средств автоматизации и без них.',
  'Приложение, через которое я загружаю документ, передаёт его застройщику и не хранит его у себя.',
  'Согласие действует до достижения цели обработки или до его отзыва. Я могу отозвать согласие, направив застройщику письменное заявление; отзыв не влияет на законность обработки, проведённой до него.',
].join('\n\n');

const CONSENT_TOKEN_TTL_HOURS = Math.max(1, parseInt(process.env.CONSENT_TOKEN_TTL_HOURS || '24', 10) || 24);

async function consentTextVersion() {
  try {
    const r = await pool.query("SELECT value FROM app_settings WHERE key = 'buyer_consent_version'");
    return String(r.rows[0]?.value || '1');
  } catch { return '1'; }
}

// Общая доставка паспорта: одна и та же для риелтора и для покупателя, чтобы
// денежный путь в amoCRM не разъехался на две расходящиеся копии.
async function deliverPassport({ booking, unit, file, buyerName, buyerPhone, bookingId }) {
  const emailSent = await sendDocumentEmail(
    `📋 Паспорт покупателя — Кв.${unit.number}, ${booking.project_id}`, file ? [file] : [],
    { agentName: booking.agent_name, agentPhone: booking.agent_phone, agentCompany: booking.agent_company,
      buyerName: buyerName || '', buyerPhone: buyerPhone || '',
      unitNumber: unit.number, unitFloor: unit.floor, unitPrice: unit.price, projectId: booking.project_id }
  );

  let renewedExpiresAt = null;
  await withTransaction(async (client) => {
    const updatedRes = await client.query(
      `UPDATE bookings
       SET passport_sent = TRUE, passport_sent_at = NOW(), buyer_name = $1, buyer_phone = $2,
           stage = 'PASSPORT_SENT',
           consent_transfer = TRUE,
           consent_transfer_at = NOW(),
           consent_token = NULL,
           expires_at = NOW() + ($4::int * INTERVAL '1 hour'),
           reminder_12h_sent = FALSE,
           reminder_6h_sent = FALSE
       WHERE id = $3 AND COALESCE(stage, 'INIT') NOT IN ('CANCELLED', 'COMPLETE')
       RETURNING expires_at`,
      [buyerName, buyerPhone, bookingId, BOOKING_HOLD_HOURS]
    );
    if (!updatedRes.rowCount) throw { status: 409, msg: 'Бронь закрыта' };
    await client.query(`UPDATE units SET status = 'BOOKED' WHERE id = $1 AND status <> 'SOLD'`, [booking.unit_id]);
    renewedExpiresAt = updatedRes.rows[0]?.expires_at || null;
  });
  // Паспорт у застройщика — квартира должна стать занятой и в его Profitbase
  reserveInProfitbase(bookingId).catch(e => console.error('Profitbase reserve error:', e.message));

  const userFull = await pool.query('SELECT * FROM users WHERE id = $1', [booking.user_id]);
  const freshBooking = await pool.query('SELECT * FROM bookings WHERE id = $1', [bookingId]);
  const fresh = freshBooking.rows[0] || {};
  const bookingForCRM = { ...booking, amocrm_lead_id: fresh.amocrm_lead_id || booking.amocrm_lead_id };
  const consentLine = fresh.buyer_consent_at
    ? `✅ Согласие покупателя получено ${new Date(fresh.buyer_consent_at).toLocaleString('ru-RU')} (ред. ${fresh.buyer_consent_version || '—'})`
    : `⚠️ Согласие покупателя не зафиксировано`;

  syncToAmoCRM(bookingForCRM, userFull.rows[0], unit, { buyer: { name: buyerName, phone: buyerPhone } }).then(async (leadId) => {
    if (leadId) {
      await pool.query('UPDATE bookings SET amocrm_lead_id = $1, amocrm_synced = TRUE WHERE id = $2', [String(leadId), bookingId]);
      const noteText = `📋 Данные бронирования\n\n` +
        `🏠 Квартира: №${unit.number}, этаж ${unit.floor}, ${unit.rooms}-к, ${unit.area} м²\n` +
        `💰 Цена: ${Number(unit.price).toLocaleString('ru-RU')} ₽\n` +
        `📁 Проект: ${booking.project_id}\n\n` +
        `👤 Покупатель: ${buyerName || '—'}\n📞 Телефон покупателя: ${buyerPhone || '—'}\n\n` +
        `${consentLine}\n\n` +
        `🤝 Риелтор: ${booking.agent_name} (${booking.agent_company})\n📞 Телефон риелтора: ${booking.agent_phone}\n\n` +
        `📎 Паспорт: ${file ? file.originalname : 'отправлен на email'}`;
      await attachNoteToAmoCRM(leadId, noteText, file ? [file] : [], 'passport');
      // Квартира в карточке сделки (нужен виджет Profitbase в amoCRM застройщика)
      if (profitbase.enabled && profitbase.config.linkDeals && !(await pool.query(
        'SELECT local_inventory FROM projects WHERE id = $1', [unit.project_id || booking.project_id]
      )).rows[0]?.local_inventory) {
        profitbase.linkDeal(booking.unit_id, leadId)
          .catch(e => console.warn(`Profitbase: квартира не привязана к сделке ${leadId}: ${e.message}`));
      }
    }
  }).catch(e => console.error('AmoCRM error:', e));

  return { emailSent, renewedExpiresAt };
}

async function loadBookingWithAgent(bookingId) {
  const r = await pool.query(
    `SELECT b.*, u.first_name as agent_name, u.phone as agent_phone, u.company as agent_company
     FROM bookings b JOIN users u ON b.user_id = u.id WHERE b.id = $1`, [bookingId]);
  return r.rows[0] || null;
}

// Риелтор запрашивает ссылку и пересылает её покупателю сам: приложение не
// отправляет сообщений, значит не собирает контакты покупателя отдельно.
app.post('/api/bookings/:id/consent-link', rateLimitByUser(60000, 20), async (req, res) => {
  try {
    const dbUser = await resolveDbUser(req.body?.initData);
    if (!dbUser) return res.status(401).json({ error: 'Invalid signature' });
    const booking = await loadBookingWithAgent(req.params.id);
    if (!booking) return res.status(404).json({ error: 'Бронь не найдена' });
    if (dbUser.id !== booking.user_id) return res.status(403).json({ error: 'Not your booking' });
    if (booking.passport_sent) return res.status(400).json({ error: 'Паспорт уже отправлен' });
    if (['CANCELLED', 'COMPLETE'].includes(booking.stage)) return res.status(409).json({ error: 'Бронь закрыта' });

    // Действующую ссылку отдаём ту же: риелтор мог уже переслать её покупателю,
    // и повторное открытие QR не должно молча ломать отправленное сообщение.
    const base = process.env.APP_URL || '';
    const alive = booking.consent_token && booking.consent_token_expires && new Date(booking.consent_token_expires) > new Date(Date.now() + 60 * 60 * 1000);
    if (alive) {
      return res.json({ success: true, url: `${base}/consent/${booking.consent_token}`, expiresAt: booking.consent_token_expires });
    }

    const token = crypto.randomBytes(32).toString('hex');
    const upd = await pool.query(
      `UPDATE bookings SET consent_token = $1, consent_token_expires = NOW() + ($2::int * INTERVAL '1 hour') WHERE id = $3
       RETURNING consent_token_expires`,
      [token, CONSENT_TOKEN_TTL_HOURS, booking.id]
    );
    logAudit(dbUser, 'booking.consent_link_issued', 'booking', booking.id, {});
    res.json({ success: true, url: `${base}/consent/${token}`, expiresAt: upd.rows[0]?.consent_token_expires });
  } catch (e) {
    console.error('Consent link error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// Риелтор держит QR на экране и видит, дошёл ли покупатель до согласия и паспорта.
// Отдаём только два флага по собственной брони — без данных покупателя.
app.post('/api/bookings/:id/consent-status', rateLimitByUser(60000, 40), async (req, res) => {
  try {
    const dbUser = await resolveDbUser(req.body?.initData);
    if (!dbUser) return res.status(401).json({ error: 'Invalid signature' });
    const r = await pool.query('SELECT user_id, buyer_consent, passport_sent, expires_at FROM bookings WHERE id = $1', [req.params.id]);
    const b = r.rows[0];
    if (!b) return res.status(404).json({ error: 'Бронь не найдена' });
    if (b.user_id !== dbUser.id) return res.status(403).json({ error: 'Not your booking' });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ consentGiven: b.buyer_consent === true, passportSent: b.passport_sent === true, expiresAt: b.expires_at });
  } catch (e) {
    console.error('Consent status error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// =============================================
// ЗАЯВКА НА БРОНЬ (бронь только с паспортом)
// =============================================
// Риелтор выбирает квартиру и покупателя и получает ссылку. Квартира остаётся
// свободной: её закрепляет только загруженный покупателем паспорт. Если за это
// время квартиру забронировал другой риелтор или продал застройщик — заявка
// закрывается, паспорт никуда не уходит.

async function resolveConsentRequest(token) {
  if (!token || !/^[a-f0-9]{64}$/.test(String(token))) return null;
  const r = await pool.query(
    `SELECT r.*, un.number AS unit_number, un.floor AS unit_floor, un.area AS unit_area,
            un.rooms AS unit_rooms, un.price AS unit_price,
            p.name AS project_name, p.developer_name
     FROM booking_requests r
     LEFT JOIN units un ON un.id = r.unit_id
     LEFT JOIN projects p ON p.id = r.project_id
     WHERE r.consent_token = $1 AND r.consent_token_expires > NOW()`, [token]);
  return r.rows[0] || null;
}

async function issueRequestToken(requestId) {
  const token = crypto.randomBytes(32).toString('hex');
  const upd = await pool.query(
    `UPDATE booking_requests SET consent_token = $1, consent_token_expires = NOW() + ($2::int * INTERVAL '1 hour')
     WHERE id = $3 RETURNING consent_token_expires`,
    [token, CONSENT_TOKEN_TTL_HOURS, requestId]
  );
  return { url: `${process.env.APP_URL || ''}/consent/${token}`, expiresAt: upd.rows[0]?.consent_token_expires };
}

const requestLinkAlive = (r) => r.consent_token && r.consent_token_expires &&
  new Date(r.consent_token_expires) > new Date(Date.now() + 60 * 60 * 1000);

// Создать заявку (или вернуть уже открытую по этой квартире) и выдать ссылку покупателю
app.post('/api/booking-requests', rateLimitByUser(900000, 30), async (req, res) => {
  const { initData, unitId, projectId } = req.body || {};
  const buyerName = String(req.body?.buyerName || '').trim().slice(0, 200) || null;
  const buyerPhone = String(req.body?.buyerPhone || '').trim().slice(0, 40) || null;
  try {
    const user = await resolveDbUser(initData);
    if (!user) return res.status(401).json({ error: 'Invalid signature' });
    if (!user.is_registered) return res.status(400).json({ error: 'Сначала зарегистрируйтесь' });
    if (user.approval_status !== 'approved' && !isStaff(user)) {
      return res.status(403).json({ error: 'Бронирование откроется после одобрения заявки' });
    }
    if (!unitId) return res.status(400).json({ error: 'unitId required' });
    if (!buyerName || !buyerPhone) return res.status(400).json({ error: 'Укажите ФИО и телефон покупателя' });

    const freshFeed = await refreshFeedBeforeBooking(unitId, projectId);
    if (!freshFeed.ok && freshFeed.status === 404) {
      return res.status(404).json({ error: freshFeed.msg || 'Квартира не найдена' });
    }
    const unit = (await pool.query('SELECT * FROM units WHERE id = $1', [unitId])).rows[0];
    if (!unit) return res.status(404).json({ error: 'Квартира не найдена' });
    const active = await pool.query("SELECT 1 FROM bookings WHERE unit_id = $1 AND COALESCE(stage, 'INIT') != 'CANCELLED'", [unitId]);
    if (unit.status !== 'FREE' || active.rows.length > 0) {
      return res.status(400).json({ error: 'Квартира уже забронирована или продана' });
    }

    const open = (await pool.query(
      "SELECT * FROM booking_requests WHERE user_id = $1 AND unit_id = $2 AND status = 'OPEN' ORDER BY id DESC LIMIT 1",
      [user.id, unitId]
    )).rows[0];
    let requestId;
    if (open) {
      requestId = open.id;
      await pool.query('UPDATE booking_requests SET buyer_name = $1, buyer_phone = $2 WHERE id = $3', [buyerName, buyerPhone, requestId]);
      if (requestLinkAlive(open)) {
        return res.json({ success: true, requestId, url: `${process.env.APP_URL || ''}/consent/${open.consent_token}`, expiresAt: open.consent_token_expires });
      }
    } else {
      const ins = await pool.query(
        `INSERT INTO booking_requests (user_id, unit_id, project_id, buyer_name, buyer_phone)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [user.id, unitId, unit.project_id || projectId, buyerName, buyerPhone]
      );
      requestId = ins.rows[0].id;
      logAudit(user, 'booking_request.create', 'unit', unitId, { request_id: requestId });
    }
    const link = await issueRequestToken(requestId);
    res.json({ success: true, requestId, ...link });
  } catch (e) {
    console.error('Booking request error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

async function loadOwnRequest(req, res) {
  const dbUser = await resolveDbUser(req.body?.initData);
  if (!dbUser) { res.status(401).json({ error: 'Invalid signature' }); return null; }
  const r = (await pool.query('SELECT * FROM booking_requests WHERE id = $1', [req.params.id])).rows[0];
  if (!r) { res.status(404).json({ error: 'Заявка не найдена' }); return null; }
  if (r.user_id !== dbUser.id) { res.status(403).json({ error: 'Это не ваша заявка' }); return null; }
  return { dbUser, r };
}

app.post('/api/booking-requests/:id/link', rateLimitByUser(60000, 20), async (req, res) => {
  try {
    const own = await loadOwnRequest(req, res);
    if (!own) return;
    const { r } = own;
    if (r.status !== 'OPEN') return res.status(400).json({ error: r.status === 'BOOKED' ? 'Паспорт уже отправлен' : 'Заявка закрыта', status: r.status });
    if (requestLinkAlive(r)) {
      return res.json({ success: true, url: `${process.env.APP_URL || ''}/consent/${r.consent_token}`, expiresAt: r.consent_token_expires });
    }
    res.json({ success: true, ...(await issueRequestToken(r.id)) });
  } catch (e) {
    console.error('Booking request link error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// Риелтор держит QR на экране и видит, где покупатель. Без данных покупателя.
app.post('/api/booking-requests/:id/status', rateLimitByUser(60000, 40), async (req, res) => {
  try {
    const own = await loadOwnRequest(req, res);
    if (!own) return;
    const { r } = own;
    let expiresAt = null;
    if (r.booking_id) {
      expiresAt = (await pool.query('SELECT expires_at FROM bookings WHERE id = $1', [r.booking_id])).rows[0]?.expires_at || null;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      status: r.status, consentGiven: r.buyer_consent === true, passportSent: r.status === 'BOOKED',
      lost: r.status === 'LOST', bookingId: r.booking_id, expiresAt,
    });
  } catch (e) {
    console.error('Booking request status error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/booking-requests/:id/cancel', rateLimitByUser(60000, 20), async (req, res) => {
  try {
    const own = await loadOwnRequest(req, res);
    if (!own) return;
    await pool.query(
      "UPDATE booking_requests SET status = 'CANCELLED', consent_token = NULL, closed_at = NOW() WHERE id = $1 AND status = 'OPEN'",
      [own.r.id]
    );
    logAudit(own.dbUser, 'booking_request.cancel', 'booking_request', own.r.id, {});
    res.json({ success: true });
  } catch (e) {
    console.error('Booking request cancel error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// Открытые заявки риелтора — чтобы на шахматке вернуться к ссылке
app.post('/api/booking-requests/my', async (req, res) => {
  try {
    const dbUser = await resolveDbUser(req.body?.initData);
    if (!dbUser) return res.status(401).json({ error: 'Invalid signature' });
    const r = await pool.query(
      `SELECT id, unit_id, project_id, buyer_consent, consent_token_expires FROM booking_requests
       WHERE user_id = $1 AND status = 'OPEN' AND consent_token_expires > NOW()
       ORDER BY id DESC`, [dbUser.id]);
    res.json(r.rows.map(x => ({ id: x.id, unitId: x.unit_id, projectId: x.project_id, consentGiven: x.buyer_consent === true, linkExpiresAt: x.consent_token_expires })));
  } catch (e) {
    console.error('Booking requests list error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// Паспорт по заявке пришёл: атомарно превращаем заявку в бронь.
// Возвращает { booking } или { lost: true }, если квартиру уже заняли.
async function bookFromRequest(requestId) {
  try {
    return await withTransaction(async (client) => {
      const r = (await client.query('SELECT * FROM booking_requests WHERE id = $1 FOR UPDATE', [requestId])).rows[0];
      if (!r || r.status !== 'OPEN') return { closed: true, status: r?.status };
      const unit = (await client.query('SELECT * FROM units WHERE id = $1 FOR UPDATE', [r.unit_id])).rows[0];
      const active = await client.query("SELECT 1 FROM bookings WHERE unit_id = $1 AND COALESCE(stage, 'INIT') != 'CANCELLED'", [r.unit_id]);
      if (!unit || unit.status !== 'FREE' || active.rows.length > 0) {
        await client.query("UPDATE booking_requests SET status = 'LOST', consent_token = NULL, closed_at = NOW() WHERE id = $1", [r.id]);
        return { lost: true, request: r, unit };
      }
      const agent = (await client.query('SELECT * FROM users WHERE id = $1', [r.user_id])).rows[0] || {};
      const booking = (await client.query(
        `INSERT INTO bookings (user_id, unit_id, project_id, user_phone, user_name, user_company, stage, expires_at,
                               buyer_name, buyer_phone, buyer_consent, buyer_consent_at, buyer_consent_ip_hash,
                               buyer_consent_user_agent, buyer_consent_version)
         VALUES ($1, $2, $3, $4, $5, $6, 'INIT', NOW() + ($7::int * INTERVAL '1 hour'), $8, $9, TRUE, $10, $11, $12, $13)
         RETURNING *`,
        [r.user_id, r.unit_id, r.project_id, agent.phone, agent.first_name, agent.company, BOOKING_HOLD_HOURS,
         r.buyer_name, r.buyer_phone, r.buyer_consent_at, r.buyer_consent_ip_hash, r.buyer_consent_user_agent, r.buyer_consent_version]
      )).rows[0];
      await client.query("UPDATE units SET status = 'BOOKED' WHERE id = $1", [r.unit_id]);
      await client.query(
        "UPDATE booking_requests SET status = 'BOOKED', booking_id = $1, consent_token = NULL, closed_at = NOW() WHERE id = $2",
        [booking.id, r.id]
      );
      // Остальные заявки на эту квартиру больше не нужны
      const others = await client.query(
        "UPDATE booking_requests SET status = 'LOST', consent_token = NULL, closed_at = NOW() WHERE unit_id = $1 AND status = 'OPEN' AND id != $2 RETURNING user_id",
        [r.unit_id, r.id]
      );
      return { booking, request: r, unit, otherUserIds: others.rows.map(x => x.user_id) };
    });
  } catch (e) {
    // Параллельная бронь успела раньше — уникальный индекс не дал создать вторую
    if (e.code === '23505' && e.constraint === 'idx_bookings_one_active_per_unit') {
      await pool.query("UPDATE booking_requests SET status = 'LOST', consent_token = NULL, closed_at = NOW() WHERE id = $1 AND status = 'OPEN'", [requestId]);
      return { lost: true };
    }
    throw e;
  }
}

async function notifyUserById(userId, text) {
  try {
    const u = (await pool.query('SELECT telegram_id, max_id, platform FROM users WHERE id = $1', [userId])).rows[0];
    if (u) await notifyUser(u, text, getAppOpenKeyboard());
  } catch (e) { console.error('notifyUserById error:', e.message); }
}

async function handleRequestPassport(request, file, res) {
  if (!request.buyer_consent) return res.status(400).json({ error: 'Сначала подтвердите согласие' });
  if (!file) return res.status(400).json({ error: 'Файл не выбран' });
  const label = `кв. ${request.unit_number || '?'}${request.project_name ? `, ЖК «${request.project_name}»` : ''}`;

  const result = await bookFromRequest(request.id);
  if (result.closed) {
    return res.status(400).json({ error: result.status === 'BOOKED' ? 'Документы уже отправлены' : 'Ссылка больше не действует' });
  }
  if (result.lost) {
    logAudit(null, 'booking_request.lost', 'booking_request', request.id, { unit_id: request.unit_id });
    notifyUserById(request.user_id,
      `😔 <b>Квартира уже занята</b>\n\n${escapeHtml(label)}: покупатель загрузил паспорт, но квартиру к этому моменту забронировали или продали. Паспорт никуда не отправлен.\n\nПодберите клиенту другой вариант.`);
    return res.status(409).json({ error: 'К сожалению, эту квартиру уже забронировали. Документ никуда не отправлен — риелтор свяжется с вами и предложит другой вариант.' });
  }

  const { booking } = result;
  const full = await loadBookingWithAgent(booking.id);
  const unit = (await pool.query('SELECT * FROM units WHERE id = $1', [booking.unit_id])).rows[0] || {};
  const { emailSent, renewedExpiresAt } = await deliverPassport({
    booking: full, unit, file, bookingId: booking.id,
    buyerName: booking.buyer_name || '', buyerPhone: booking.buyer_phone || '',
  });
  logAudit(null, 'booking.create_with_passport', 'booking', booking.id, { request_id: request.id, email_sent: emailSent });
  checkMissions(booking.user_id, 'booking').catch(() => {});
  notifyUserById(booking.user_id,
    `✅ <b>Квартира забронирована</b>\n\n${escapeHtml(label)}: покупатель загрузил паспорт, бронь оформлена и передана застройщику.` +
    (renewedExpiresAt ? `\nСрок брони: ${formatBookingDeadline(renewedExpiresAt)}.` : ''));
  for (const uid of result.otherUserIds || []) {
    notifyUserById(uid, `ℹ️ ${escapeHtml(label)} забронирована другим риелтором — ваша ссылка для покупателя больше не действует.`);
  }
  return res.json({ success: true });
}

async function resolveConsentBooking(token) {
  if (!token || !/^[a-f0-9]{64}$/.test(String(token))) return null;
  const r = await pool.query(
    `SELECT b.*, un.number AS unit_number, un.floor AS unit_floor, un.area AS unit_area,
            un.rooms AS unit_rooms, un.price AS unit_price,
            p.name AS project_name, p.developer_name
     FROM bookings b
     LEFT JOIN units un ON un.id = b.unit_id
     LEFT JOIN projects p ON p.id = b.project_id
     WHERE b.consent_token = $1 AND b.consent_token_expires > NOW()`, [token]);
  return r.rows[0] || null;
}

// Публичная страница покупателя. Отдаём только то, что нужно для осознанного
// согласия: что за квартира и кому уйдут документы. Ни телефона, ни данных
// риелтора, ни чужих броней.
app.get('/api/consent/:token', rateLimit(60000, 60), async (req, res) => {
  try {
    const booking = (await resolveConsentBooking(req.params.token)) || (await resolveConsentRequest(req.params.token));
    if (!booking) return res.status(404).json({ error: 'Ссылка недействительна или истекла' });
    const settings = await pool.query("SELECT key, value FROM app_settings WHERE key IN ('buyer_consent_text','buyer_consent_version','pd_operator_name')");
    const map = {};
    for (const row of settings.rows) map[row.key] = row.value;
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      project: booking.project_name || '',
      developer: booking.developer_name || '',
      unitNumber: booking.unit_number || '',
      unitFloor: booking.unit_floor || null,
      unitArea: booking.unit_area || null,
      unitRooms: booking.unit_rooms ?? null,
      buyerName: booking.buyer_name || '',
      consentText: map.buyer_consent_text || '',
      consentVersion: map.buyer_consent_version || '1',
      consentGiven: booking.buyer_consent === true,
      passportSent: booking.passport_sent === true,
    });
  } catch (e) {
    console.error('Consent fetch error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/consent/:token/accept', rateLimit(60000, 30), async (req, res) => {
  try {
    const booking = await resolveConsentBooking(req.params.token);
    if (!booking) {
      const request = await resolveConsentRequest(req.params.token);
      if (!request || request.status !== 'OPEN') return res.status(404).json({ error: 'Ссылка недействительна или истекла' });
      const version = await consentTextVersion();
      await pool.query(
        `UPDATE booking_requests SET buyer_consent = TRUE, buyer_consent_at = NOW(),
                buyer_consent_ip_hash = $1, buyer_consent_user_agent = $2, buyer_consent_version = $3
         WHERE id = $4`,
        [hashConsentValue(req.ip), String(req.get('user-agent') || '').slice(0, 500), version, request.id]
      );
      logAudit(null, 'booking_request.buyer_consent_given', 'booking_request', request.id, { version });
      return res.json({ success: true, version });
    }
    if (booking.passport_sent) return res.status(400).json({ error: 'Документы уже отправлены' });
    const version = await consentTextVersion();
    await pool.query(
      `UPDATE bookings SET buyer_consent = TRUE, buyer_consent_at = NOW(),
              buyer_consent_ip_hash = $1, buyer_consent_user_agent = $2, buyer_consent_version = $3
       WHERE id = $4`,
      [hashConsentValue(req.ip), String(req.get('user-agent') || '').slice(0, 500), version, booking.id]
    );
    logAudit(null, 'booking.buyer_consent_given', 'booking', booking.id, { version });
    res.json({ success: true, version });
  } catch (e) {
    console.error('Consent accept error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// Покупатель загружает документ сам. Согласие к этому моменту обязано быть
// зафиксировано — иначе мы снова принимаем чужие данные без основания.
app.post('/api/consent/:token/passport', rateLimit(3600000, 10), upload.single('passport'), async (req, res) => {
  try {
    const booking = await resolveConsentBooking(req.params.token);
    if (!booking) {
      const request = await resolveConsentRequest(req.params.token);
      if (!request) return res.status(404).json({ error: 'Ссылка недействительна или истекла' });
      return await handleRequestPassport(request, req.file, res);
    }
    if (!booking.buyer_consent) return res.status(400).json({ error: 'Сначала подтвердите согласие' });
    if (booking.passport_sent) return res.status(400).json({ error: 'Документы уже отправлены' });
    if (!req.file) return res.status(400).json({ error: 'Файл не выбран' });

    const full = await loadBookingWithAgent(booking.id);
    const unitRes = await pool.query('SELECT * FROM units WHERE id = $1', [booking.unit_id]);
    const unit = unitRes.rows[0] || {};

    const { emailSent } = await deliverPassport({
      booking: full, unit, file: req.file, bookingId: booking.id,
      buyerName: booking.buyer_name || '', buyerPhone: booking.buyer_phone || '',
    });

    logAudit(null, 'booking.passport_upload_by_buyer', 'booking', booking.id, { email_sent: emailSent });
    res.json({ success: true });
  } catch (e) {
    console.error('Buyer passport upload error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// Шаг 1: Загрузка паспорта → квартира BOOKED
app.post('/api/bookings/:id/passport', requireDocumentUploadEnabled, upload.single('passport'), async (req, res) => {
  try {
    if (!DOCUMENT_UPLOAD_ENABLED) {
      return res.status(503).json({
        error: 'Загрузка документов временно отключена до настройки прямого согласия покупателя и защищённого хранения',
      });
    }
    const { initData, buyerName, buyerPhone, consentTransfer } = req.body;
    const dbUser = await resolveDbUser(initData);
    if (!dbUser) return res.status(401).json({ error: 'Invalid signature' });

    const bookingRes = await pool.query('SELECT b.*, u.first_name as agent_name, u.phone as agent_phone, u.company as agent_company FROM bookings b JOIN users u ON b.user_id = u.id WHERE b.id = $1', [req.params.id]);
    if (bookingRes.rows.length === 0) return res.status(404).json({ error: 'Booking not found' });
    const booking = bookingRes.rows[0];

    if (dbUser.id !== booking.user_id) return res.status(403).json({ error: 'Not your booking' });
    if (['CANCELLED', 'COMPLETE'].includes(booking.stage)) return res.status(409).json({ error: 'Бронь закрыта' });
    if (booking.passport_sent) return res.status(400).json({ error: 'Паспорт уже отправлен' });
    // Согласие на обработку даёт покупатель, а не риелтор.
    if (!booking.buyer_consent) {
      return res.status(403).json({ error: 'Покупатель ещё не подтвердил согласие. Отправьте ему ссылку.' });
    }
    if (!(consentTransfer === 'true' || consentTransfer === true)) {
      return res.status(400).json({ error: 'Не подтверждено законное основание передачи документов покупателя' });
    }
    if (!req.file) return res.status(400).json({ error: 'Файл паспорта не выбран' });

    const unitRes = await pool.query('SELECT * FROM units WHERE id = $1', [booking.unit_id]);
    const unit = unitRes.rows[0] || {};

    const files = req.file ? [req.file] : [];
    const emailSent = await sendDocumentEmail(
      `📋 Паспорт покупателя — Кв.${unit.number}, ${booking.project_id}`, files,
      { agentName: booking.agent_name, agentPhone: booking.agent_phone, agentCompany: booking.agent_company,
        buyerName: buyerName || '', buyerPhone: buyerPhone || '',
        unitNumber: unit.number, unitFloor: unit.floor, unitPrice: unit.price, projectId: booking.project_id }
    );

    let renewedExpiresAt = null;
    await withTransaction(async (client) => {
      const updatedRes = await client.query(
        `UPDATE bookings
         SET passport_sent = TRUE, passport_sent_at = NOW(), buyer_name = $1, buyer_phone = $2,
             stage = 'PASSPORT_SENT',
             consent_transfer = $3,
             consent_transfer_at = CASE WHEN $3 THEN NOW() ELSE NULL END,
             -- Срок брони отмеряет ПРОСТОЙ, а не возраст сделки: реальный шаг
             -- продлевает его на полный срок заново, а напоминания включаются
             -- по новой, иначе они уже «израсходованы» на прошлое окно.
             expires_at = NOW() + ($5::int * INTERVAL '1 hour'),
             reminder_12h_sent = FALSE,
             reminder_6h_sent = FALSE
         WHERE id = $4 AND COALESCE(stage, 'INIT') NOT IN ('CANCELLED', 'COMPLETE')
         RETURNING expires_at`,
        [buyerName, buyerPhone, consentTransfer === 'true' || consentTransfer === true, req.params.id, BOOKING_HOLD_HOURS]
      );
      if (!updatedRes.rowCount) throw { status: 409, msg: 'Бронь закрыта' };
      await client.query(`UPDATE units SET status = 'BOOKED' WHERE id = $1 AND status <> 'SOLD'`, [booking.unit_id]);
      renewedExpiresAt = updatedRes.rows[0]?.expires_at || null;
    });

    // AmoCRM: создаём лид при загрузке паспорта (когда есть все данные покупателя)
    console.log(`🔖 [PASSPORT endpoint] booking #${booking.id}: вызываю syncToAmoCRM`);
    const userFull = await pool.query('SELECT * FROM users WHERE id = $1', [booking.user_id]);
    // Перечитываем booking из БД — может уже быть amocrm_lead_id (от параллельного вызова)
    const freshBooking = await pool.query('SELECT * FROM bookings WHERE id = $1', [booking.id]);
    const bookingForCRM = { ...booking, amocrm_lead_id: freshBooking.rows[0]?.amocrm_lead_id || booking.amocrm_lead_id };
    const passportFile = req.file || null;
    reserveInProfitbase(booking.id).catch(e => console.error('Profitbase reserve error:', e.message));
    syncToAmoCRM(bookingForCRM, userFull.rows[0], unit, { buyer: { name: buyerName, phone: buyerPhone } }).then(async (leadId) => {
      if (leadId) {
        await pool.query('UPDATE bookings SET amocrm_lead_id = $1, amocrm_synced = TRUE WHERE id = $2', [String(leadId), booking.id]);
        const noteText = `📋 Данные бронирования\n\n` +
          `🏠 Квартира: №${unit.number}, этаж ${unit.floor}, ${unit.rooms}-к, ${unit.area} м²\n` +
          `💰 Цена: ${Number(unit.price).toLocaleString('ru-RU')} ₽\n` +
          `📁 Проект: ${booking.project_id}\n\n` +
          `👤 Покупатель: ${buyerName || '—'}\n📞 Телефон покупателя: ${buyerPhone || '—'}\n\n` +
          `🤝 Риелтор: ${booking.agent_name} (${booking.agent_company})\n📞 Телефон риелтора: ${booking.agent_phone}\n\n` +
          `📎 Паспорт: ${passportFile ? passportFile.originalname : 'отправлен на email'}`;
        await attachNoteToAmoCRM(leadId, noteText, passportFile ? [passportFile] : [], 'passport');
      }
    }).catch(e => console.error('AmoCRM error:', e));

    logAudit(dbUser, 'booking.passport_upload', 'booking', booking.id, { unit_id: booking.unit_id, email_sent: emailSent, file: req.file?.originalname || null });
    res.json({ success: true, emailSent, stage: 'PASSPORT_SENT', expiresAt: renewedExpiresAt });
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.msg });
    console.error('Passport upload error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// Шаг 2: Загрузка пакета документов для ипотеки
app.post('/api/bookings/:id/documents', requireDocumentUploadEnabled, upload.array('documents', 10), async (req, res) => {
  try {
    if (!DOCUMENT_UPLOAD_ENABLED) {
      return res.status(503).json({ error: 'Загрузка документов временно отключена' });
    }
    const { initData } = req.body;
    const dbUser = await resolveDbUser(initData);
    if (!dbUser) return res.status(401).json({ error: 'Invalid signature' });

    const bookingRes = await pool.query('SELECT b.*, u.first_name as agent_name, u.phone as agent_phone, u.company as agent_company FROM bookings b JOIN users u ON b.user_id = u.id WHERE b.id = $1', [req.params.id]);
    if (bookingRes.rows.length === 0) return res.status(404).json({ error: 'Booking not found' });
    const booking = bookingRes.rows[0];

    if (dbUser.id !== booking.user_id) return res.status(403).json({ error: 'Not your booking' });
    if (['CANCELLED', 'COMPLETE'].includes(booking.stage)) return res.status(409).json({ error: 'Бронь закрыта' });
    if (!booking.passport_sent) return res.status(400).json({ error: 'Сначала отправьте паспорт' });
    if (booking.docs_sent) return res.status(400).json({ error: 'Документы уже отправлены' });

    const unitRes = await pool.query('SELECT * FROM units WHERE id = $1', [booking.unit_id]);
    const unit = unitRes.rows[0] || {};

    const files = req.files || [];
    const emailSent = await sendDocumentEmail(
      `📋 Документы для ипотеки — Кв.${unit.number}, ${booking.project_id}`, files,
      { agentName: booking.agent_name, agentPhone: booking.agent_phone, agentCompany: booking.agent_company,
        buyerName: booking.buyer_name || '', buyerPhone: booking.buyer_phone || '',
        unitNumber: unit.number, unitFloor: unit.floor, unitPrice: unit.price, projectId: booking.project_id }
    );

    // Документы отправлены — сделка сдвинулась, отсчёт простоя начинается заново.
    const updated = await pool.query(`
      UPDATE bookings
      SET docs_sent = TRUE, docs_sent_at = NOW(), stage = 'DOCS_SENT',
          expires_at = NOW() + ($2::int * INTERVAL '1 hour'),
          reminder_12h_sent = FALSE,
          reminder_6h_sent = FALSE
      WHERE id = $1 AND COALESCE(stage, 'INIT') NOT IN ('CANCELLED', 'COMPLETE')
    `, [req.params.id, BOOKING_HOLD_HOURS]);
    if (!updated.rowCount) return res.status(409).json({ error: 'Бронь закрыта' });

    const userFull = await pool.query('SELECT * FROM users WHERE id = $1', [booking.user_id]);
    const freshBooking = await pool.query('SELECT * FROM bookings WHERE id = $1', [booking.id]);
    const bookingForCRM = { ...booking, amocrm_lead_id: freshBooking.rows[0]?.amocrm_lead_id || booking.amocrm_lead_id };
    syncToAmoCRM(bookingForCRM, userFull.rows[0], unit, { buyer: { name: booking.buyer_name, phone: booking.buyer_phone } }).then(async (leadId) => {
      if (leadId) {
        await pool.query('UPDATE bookings SET amocrm_lead_id = $1, amocrm_synced = TRUE WHERE id = $2', [String(leadId), booking.id]);
        const noteText = `📋 Документы для ипотеки\n\n` +
          `🏠 Квартира: №${unit.number}, этаж ${unit.floor}, ${unit.rooms}-к, ${unit.area} м²\n` +
          `💰 Цена: ${Number(unit.price).toLocaleString('ru-RU')} ₽\n` +
          `📁 Проект: ${booking.project_id}\n\n` +
          `👤 Покупатель: ${booking.buyer_name || '—'}\n📞 Телефон покупателя: ${booking.buyer_phone || '—'}\n\n` +
          `🤝 Риелтор: ${booking.agent_name} (${booking.agent_company})\n📞 Телефон риелтора: ${booking.agent_phone}\n\n` +
          `📎 Файлы: ${files.length ? files.map(f => f.originalname).join(', ') : 'нет файлов'}`;
        await attachNoteToAmoCRM(leadId, noteText, files, 'mortgage-documents');
      }
    }).catch(e => console.error('AmoCRM documents error:', e));

    // Квартира остаётся BOOKED, deals_closed НЕ увеличивается
    // Сделка подтверждается админом через /api/bookings/:id/complete
    logAudit(dbUser, 'booking.documents_upload', 'booking', booking.id, { unit_id: booking.unit_id, email_sent: emailSent, files: files.map(f => f.originalname) });
    res.json({ success: true, emailSent, stage: 'DOCS_SENT' });
  } catch (e) {
    console.error('Documents upload error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// Подтверждение сделки (только админ) — присуждает золотую монету.
// Кнопка админа сама по себе продажу не доказывает: сначала сверяемся с amoCRM
// (лид выигран, покупатель новый). Не сошлось — подтвердить можно только вручную,
// с письменной причиной, которая попадёт в журнал золота и в алерт.
app.post('/api/bookings/:id/complete', async (req, res) => {
  try {
    const admin = await adminActor(req);
    if (!admin) return res.status(403).json({ error: 'Forbidden' });
    const bookingRes = await pool.query('SELECT * FROM bookings WHERE id = $1', [req.params.id]);
    if (bookingRes.rows.length === 0) return res.status(404).json({ error: 'Booking not found' });
    const booking = bookingRes.rows[0];
    if (booking.stage === 'COMPLETE') return res.status(400).json({ error: 'Сделка уже подтверждена' });
    if (booking.stage !== 'DOCS_SENT') return res.status(400).json({ error: 'Документы ещё не отправлены' });

    const override = req.body?.override === true;
    const overrideReason = String(req.body?.overrideReason || '').trim().slice(0, 500);
    const check = await verifyDealInAmo({
      leadId: booking.amocrm_lead_id,
      buyerPhone: booking.buyer_phone,
      bookingCreatedAt: booking.created_at,
      statusNames: amocrmStatusNames,
    });
    if (!check.ok) {
      if (!override) {
        return res.status(409).json({ error: 'Сделка не прошла сверку с amoCRM', problems: check.problems, checked: check.checked });
      }
      if (overrideReason.length < 10) {
        return res.status(400).json({ error: 'Опишите, почему подтверждаете без сверки (не короче 10 символов)' });
      }
    }
    const note = check.ok
      ? 'Сверено с amoCRM: лид «Успешно реализовано», покупатель новый'
      : `Подтверждено вручную: ${overrideReason}. Не сошлось: ${check.problems.join('; ')}`;

    const entry = await withTransaction(async (client) => {
      const upd = await client.query("UPDATE bookings SET stage = 'COMPLETE' WHERE id = $1 AND stage = 'DOCS_SENT' RETURNING id", [booking.id]);
      if (!upd.rowCount) throw { status: 409, msg: 'Сделку уже подтвердили' };
      await client.query(`UPDATE units SET status = 'SOLD' WHERE id = $1`, [booking.unit_id]);
      await client.query('UPDATE users SET deals_closed = deals_closed + 1 WHERE id = $1', [booking.user_id]);
      return addGold(client, {
        userId: booking.user_id, delta: 1, reason: 'deal', bookingId: booking.id,
        leadId: booking.amocrm_lead_id, actorUserId: admin.id, note, hold: true,
      });
    });

    const userRes = await pool.query('SELECT telegram_id, max_id, platform, first_name FROM users WHERE id = $1', [booking.user_id]);
    if (userRes.rows[0]) {
      const unlock = entry.available_at && new Date(entry.available_at) > new Date()
        ? `\n\nМонету можно будет обменять в магазине с ${new Date(entry.available_at).toLocaleDateString('ru-RU')} — после проверки сделки.`
        : '';
      notifyUser(userRes.rows[0],
        `🎉 <b>Сделка подтверждена!</b>\n\nПоздравляем, ${escapeHtml(userRes.rows[0].first_name || 'партнёр')}! Вам начислена 1 золотая монета 🪙${unlock}`);
    }
    if (!check.ok) {
      notifyAdmin(
        `⚠️ <b>Сделка подтверждена без сверки с amoCRM</b>\n\nБронь #${booking.id}, начислено 1 золото.\n` +
        `Причина: ${escapeHtml(overrideReason)}\nНе сошлось: ${escapeHtml(check.problems.join('; '))}`
      ).catch(() => {});
    }
    checkMissions(booking.user_id, 'booking').catch(() => {});
    console.log(`✅ Сделка подтверждена: booking=${booking.id}, user=${booking.user_id}, +1 gold${check.ok ? '' : ' (вручную)'}`);
    logAuditFromRequest(req, 'booking.complete', 'booking', booking.id, {
      unit_id: booking.unit_id, realtor_user_id: booking.user_id,
      amo_verified: check.ok, override: !check.ok, override_reason: check.ok ? null : overrideReason, problems: check.ok ? null : check.problems,
    });
    res.json({ success: true, stage: 'COMPLETE', verified: check.ok, availableAt: entry.available_at });
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.msg });
    console.error('Complete booking error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// Отмена подтверждения сделки (только админ) — отзыв золотой монеты.
// Монета аннулируется в журнале; если партнёр уже потратил её, баланс уходит в минус
// и следующая сделка его погасит. Вместе со сделкой пересчитывается миссия по ЖК.
app.post('/api/bookings/:id/revoke', async (req, res) => {
  try {
    const admin = await adminActor(req);
    if (!admin) return res.status(403).json({ error: 'Forbidden' });
    const note = String(req.body?.reason || '').trim().slice(0, 500) || 'Сделка отозвана';

    const result = await withTransaction(async (client) => {
      const booking = (await client.query("UPDATE bookings SET stage = 'DOCS_SENT' WHERE id = $1 AND stage = 'COMPLETE' RETURNING *", [req.params.id])).rows[0];
      if (!booking) throw { status: 400, msg: 'Сделка не была подтверждена' };
      await client.query(`UPDATE units SET status = 'BOOKED' WHERE id = $1`, [booking.unit_id]);
      await client.query('UPDATE users SET deals_closed = GREATEST(deals_closed - 1, 0) WHERE id = $1', [booking.user_id]);

      const deals = (await client.query("SELECT id FROM gold_ledger WHERE booking_id = $1 AND reason = 'deal' AND voided_at IS NULL", [booking.id])).rows;
      for (const d of deals) await voidGoldEntry(client, d.id, { actorUserId: admin.id, note });
      // Сделку подтвердили до появления журнала — её монета сидит в перенесённом балансе
      if (!deals.length) {
        await addGold(client, { userId: booking.user_id, delta: -1, reason: 'deal_revoke', bookingId: booking.id, actorUserId: admin.id, note });
      }

      const mission = (await client.query("SELECT * FROM missions WHERE code = 'all_projects'")).rows[0];
      if (mission) {
        const cnt = parseInt((await client.query(
          "SELECT count(DISTINCT project_id) FROM bookings WHERE user_id = $1 AND stage = 'COMPLETE'", [booking.user_id]
        )).rows[0].count, 10);
        if (cnt < mission.target_count) {
          const reopened = await client.query(
            'UPDATE user_missions SET completed = FALSE, rewarded = FALSE, completed_at = NULL, progress = $3 WHERE user_id = $1 AND mission_id = $2 AND completed = TRUE RETURNING id',
            [booking.user_id, mission.id, cnt]
          );
          if (reopened.rowCount) {
            const rewards = (await client.query(
              "SELECT id FROM gold_ledger WHERE user_id = $1 AND reason = 'mission' AND mission_code = 'all_projects' AND voided_at IS NULL", [booking.user_id]
            )).rows;
            for (const r of rewards) await voidGoldEntry(client, r.id, { actorUserId: admin.id, note: `${note} — миссия «${mission.title}» больше не выполнена` });
          }
        }
      }
      return { booking, gold: await goldSummary(client, booking.user_id) };
    });

    const { booking, gold } = result;
    console.log(`🔄 Сделка отозвана: booking=${booking.id}, user=${booking.user_id}, -1 gold`);
    logAuditFromRequest(req, 'booking.revoke', 'booking', booking.id, { unit_id: booking.unit_id, realtor_user_id: booking.user_id, note });
    res.json({
      success: true, stage: 'DOCS_SENT',
      warning: gold.available < 0 ? `Партнёр уже потратил это золото: доступный баланс ${gold.available}. Проверьте его заявки на призы.` : null,
    });
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.msg });
    console.error('Revoke booking error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// Мои бронирования
app.post('/api/bookings/my', async (req, res) => {
  try {
    const { initData } = req.body;
    const dbUser = await resolveDbUser(initData);
    if (!dbUser) return res.status(401).json({ error: 'Invalid signature' });
    const result = await pool.query(`
      SELECT b.*, un.number as unit_number, un.floor as unit_floor, un.area as unit_area,
             un.price as unit_price, un.rooms as unit_rooms, un.status as unit_status, p.name as project_name
      FROM bookings b LEFT JOIN units un ON b.unit_id = un.id LEFT JOIN projects p ON b.project_id = p.id
      WHERE b.user_id = $1 AND COALESCE(b.stage, 'INIT') != 'CANCELLED' ORDER BY b.created_at DESC
    `, [dbUser.id]);
    res.json(result.rows);
  } catch (e) { console.error('My bookings error:', e); res.status(500).json({ error: 'Server error' }); }
});

// Все бронирования (админ) — ЗАЩИЩЁН
app.post('/api/bookings/all', async (req, res) => {
  try {
    if (!await isAdminRequest(req)) return res.status(403).json({ error: 'Forbidden' });
    // Фильтр по пользователю делаем в базе. Раньше админка забирала все брони
    // системы и отсеивала нужные уже в телефоне — с ростом числа партнёров это
    // означало качать сотни килобайт ради одного профиля.
    const userId = parseInt(req.body?.userId, 10);
    const byUser = Number.isFinite(userId);
    // Ограничение — только для выборки «все подряд»: она растёт вместе с базой.
    const limit = Math.min(2000, Math.max(1, parseInt(req.body?.limit, 10) || 1000));
    const result = await pool.query(`
      SELECT b.*, u.first_name, u.last_name, u.phone, u.company, un.number as unit_number, un.project_id
      FROM bookings b LEFT JOIN users u ON b.user_id = u.id LEFT JOIN units un ON b.unit_id = un.id
      ${byUser ? 'WHERE b.user_id = $1' : ''}
      ORDER BY b.created_at DESC
      ${byUser ? '' : `LIMIT ${limit}`}
    `, byUser ? [userId] : []);
    res.json(result.rows);
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

// Снять бронь.
// Админ — любую. Риелтор — только свою и только пока она на стадии INIT, то есть
// паспорт ещё не ушёл застройщику. Это выход из ситуации, когда бронь создалась,
// а отправка паспорта сорвалась: раньше квартира висела заблокированной 72 часа,
// и распутать это мог только админ.
async function cancelBooking(req, res) {
  try {
    const { initData, unitId } = req.body;
    if (!unitId) return res.status(400).json({ error: 'unitId required' });

    const user = req.salesAccess?.actor || await resolveDbUser(initData);
    if (!user) return res.status(401).json({ error: 'Invalid signature' });

    // Без PIN админ действует в правах обычного риелтора (может снять только свою бронь)
    const isManager = Boolean(req.salesAccess) || (!!(user.is_admin || user.can_manage_bookings) && adminPinOk(req));

    const outcome = await withTransaction(async (client) => {
      const activeRes = await client.query(
        "SELECT * FROM bookings WHERE unit_id = $1 AND COALESCE(stage, 'INIT') != 'CANCELLED' FOR UPDATE",
        [unitId]
      );
      if (activeRes.rows.length === 0) throw { status: 404, msg: 'Активной брони на эту квартиру нет' };
      if (req.body.expectedBookingId != null && !activeRes.rows.some(booking => booking.id === req.body.expectedBookingId)) {
        throw { status: 409, msg: 'Бронь изменилась. Обновите шахматку' };
      }
      if (activeRes.rows.some(booking => booking.stage === 'COMPLETE')) throw { status: 409, msg: 'По квартире уже подтверждена сделка' };

      if (!isManager) {
        const own = activeRes.rows.filter(b => Number(b.user_id) === Number(user.id));
        if (own.length === 0) throw { status: 403, msg: 'Это не ваша бронь' };
        // Документы уже отправлены — отменить может только админ.
        if (own.some(b => (b.stage || 'INIT') !== 'INIT' || b.passport_sent)) {
          throw { status: 403, msg: 'Паспорт уже отправлен — снять бронь может только администратор' };
        }
        if (own.length !== activeRes.rows.length) {
          throw { status: 403, msg: 'На квартире есть чужая бронь — обратитесь к администратору' };
        }
      }

      const ids = activeRes.rows.map(b => b.id);
      await client.query(
        `UPDATE bookings SET stage = 'CANCELLED', cancel_reason = $2,
           sales_amo_release_pending = EXISTS (SELECT 1 FROM projects p WHERE p.id = bookings.project_id AND p.local_inventory)
         WHERE id = ANY($1::int[])`,
        [ids, isManager ? 'cancelled_by_admin' : 'cancelled_by_agent']
      );
      // Освобождаем квартиру только если других активных броней не осталось.
      await client.query(`
        UPDATE units u SET status = 'FREE', updated_at = NOW()
        WHERE u.id = $1
          -- Проданную застройщиком не освобождаем: иначе она всплывёт свободной
          AND u.status = 'BOOKED'
          AND NOT EXISTS (
            SELECT 1 FROM bookings b
            WHERE b.unit_id = u.id AND COALESCE(b.stage, 'INIT') != 'CANCELLED'
          )
      `, [unitId]);
      return { ids, byAgent: !isManager };
    });

    console.log(`🔓 Бронь снята: unit=${unitId}, bookings=${outcome.ids.join(',')}, by user=${user.id} (${isManager ? 'admin' : 'owner'})`);
    logAudit(user, isManager ? 'booking.cancel_by_admin' : 'booking.cancel_by_agent', 'unit', unitId, { booking_ids: outcome.ids });
    releaseBookingsOutside(outcome.ids, isManager ? 'cancelled_by_admin' : 'cancelled_by_agent');
    if (outcome.byAgent) {
      notifyAdmin(`🔓 Риелтор сам снял свою бронь до отправки паспорта\n\nКвартира: ${unitId}\nРиелтор: ${user.first_name || user.id}`)
        .catch(() => {});
    }
    res.json({ success: true });
  } catch (e) {
    if (e && e.status) return res.status(e.status).json({ error: e.msg });
    console.error('Cancel booking error:', e);
    res.status(500).json({ error: 'Server error' });
  }
}
app.post('/api/bookings/cancel', cancelBooking);
app.post('/api/sales/bookings/cancel', cancelBooking);

// =============================================
// ПОЛИТИКА ОБРАБОТКИ ПДн
// =============================================
app.get(['/legal/privacy-policy.html', '/legal/privacy-policy', '/privacy'], (req, res) => {
  const { status, html } = renderPrivacyPolicy();
  res.status(status).type('html').setHeader('Cache-Control', 'no-cache').send(html);
});

app.get(['/legal/marketing-consent.html', '/legal/marketing-consent'], (req, res) => {
  const { status, html } = renderMarketingConsent();
  res.status(status).type('html').setHeader('Cache-Control', 'no-cache').send(html);
});

app.get(['/legal/prize-rules.html', '/legal/prize-rules'], (req, res) => {
  const { status, html } = renderPrizeRules(process.env, { holdDays: GOLD_HOLD_DAYS });
  res.status(status).type('html').setHeader('Cache-Control', 'no-cache').send(html);
});

app.get(['/legal/terms.html', '/legal/terms', '/terms'], (req, res) => {
  const { status, html } = renderClubTerms(process.env, { bookingHoldHours: BOOKING_HOLD_HOURS });
  res.status(status).type('html').setHeader('Cache-Control', 'no-cache').send(html);
});

// =============================================
// CATCH-ALL (SPA fallback)
// =============================================
app.get(/.*/, (req, res) => {
  res.sendFile(path.join(__dirname, 'dist', 'index.html'));
});

// Централизованный error handler: ошибки multer (тип/размер файла) и любые
// необработанные исключения отдаём как JSON, без HTML-страницы и stack trace.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err instanceof multer.MulterError) {
    const msg = err.code === 'LIMIT_FILE_SIZE' ? 'Файл слишком большой (макс. 15 МБ)' : `Ошибка загрузки файла: ${err.code}`;
    return res.status(400).json({ error: msg });
  }
  if (err && /Недопустимый тип файла/.test(err.message || '')) {
    return res.status(400).json({ error: err.message });
  }
  console.error('Unhandled error:', err);
  res.status(500).json({ error: 'Server error' });
});

const PORT = process.env.PORT || 8080;

// Graceful shutdown
process.on('SIGTERM', () => { pool.end().then(() => process.exit(0)); });

// Проверка после миграций: initDb прерывается на первой же ошибке, а сервер
// стартует всё равно. Без этой проверки недостающая таблица проявлялась бы
// только как «приложение не открывается», без внятной причины в логах.
async function reportSchemaHealth() {
  const required = ['users', 'bookings', 'units', 'user_identities', 'account_link_codes'];
  try {
    const res = await pool.query(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
      [required]
    );
    const present = new Set(res.rows.map(r => r.table_name));
    const missing = required.filter(t => !present.has(t));
    if (missing.length === 0) {
      console.log('✅ Схема БД: все обязательные таблицы на месте');
    } else {
      console.error(`❌ СХЕМА НЕПОЛНАЯ. Нет таблиц: ${missing.join(', ')}. Миграции прервались — ищите выше строку с ошибкой.`);
    }
  } catch (e) {
    console.error('❌ Не удалось проверить схему БД:', e.message);
  }
}

// Старт: подключаемся к БД + регистрируем webhook
initDb().then(() => {
  reportSchemaHealth();
  if (TELEGRAM_UPDATES_MODE === 'webhook') registerWebhook();
  else startTelegramPolling({
    token: process.env.BOT_TOKEN,
    status: telegramPolling,
    onUpdate: (update) => handleTelegramUpdate(update, { trusted: true }),
  });
  syncTelegramBotProfile();
  // Регистрируем MAX webhook (no-op если MAX_ENABLED != 'true')
  if (isMaxEnabled()) {
    if (MAX_UPDATES_MODE === 'webhook') registerMaxWebhook().catch(e => console.error('[MAX] webhook reg error:', e?.message || e));
    else startMaxPolling({ apiCall: _maxApiCall, status: maxPolling, onUpdate: handleMaxUpdate });
    console.log('🟣 MAX platform: ENABLED');
  } else {
    console.log('⚪ MAX platform: disabled (set MAX_ENABLED=true to enable)');
  }
  fetchAmoCRMPipelines().then(() => fetchAmoCRMCustomFields());
  // Подтягиваем новости с сайта сразу после старта, не дожидаясь крона. Уже
  // импортированные пропускаются по source_url, так что рестарт ничего не дублирует.
  if (NEWS_IMPORT_CRON !== 'off') runNewsImport().catch(e => console.error('News import on start error:', e.message));
  app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT} | v2025-02-20-dedup`));
}).catch(err => {
  console.error('❌ Fatal: could not init DB, starting anyway...', err);
  reportSchemaHealth();
  app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT} (DB may be unavailable)`));
});
