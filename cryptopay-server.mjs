import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const here = path.dirname(fileURLToPath(import.meta.url));
const htmlPath = path.join(here, 'telegram-giveaway-miniapp.html');
const envPath = path.join(here, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !m[1].startsWith('#') && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
  }
}

const port = Number(process.env.PORT || 8787);
const testnet = process.env.CRYPTOPAY_TESTNET === '1';
const apiBase = testnet ? 'https://testnet-pay.crypt.bot/api' : 'https://pay.crypt.bot/api';
const dataDir = process.env.DATA_DIR || path.join(here, 'data');
fs.mkdirSync(dataDir, { recursive: true });
const invoiceFile = path.join(dataDir, 'cryptopay-invoices.json');
const profilesFile = path.join(dataDir, 'telegram-profiles.json');
const raffleFile = path.join(dataDir, 'raffles.json');
let persisted = {};
try { persisted = JSON.parse(fs.readFileSync(invoiceFile, 'utf8')); } catch {}
const invoices = new Map(Object.entries(persisted));
function persistInvoices() { fs.writeFileSync(invoiceFile, JSON.stringify(Object.fromEntries(invoices)), 'utf8'); }
let profiles = {};
try { profiles = JSON.parse(fs.readFileSync(profilesFile, 'utf8')); } catch {}
function persistProfiles() { fs.writeFileSync(profilesFile, JSON.stringify(profiles), 'utf8'); }
function readRaffles() {
  try { const data = JSON.parse(fs.readFileSync(raffleFile, 'utf8')); return Array.isArray(data.raffles) ? data.raffles : []; }
  catch { return []; }
}
function persistRaffles(raffles) {
  const tmp = `${raffleFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ raffles }), 'utf8');
  fs.renameSync(tmp, raffleFile);
}
function finalizeExpiredRaffles() {
  const raffles = readRaffles();
  let changed = false;
  const now = Date.now();
  for (const raffle of raffles) {
    const deadline = raffle.deadline ? Date.parse(raffle.deadline) : 0;
    if (raffle.winner || raffle.completedAt || !deadline || deadline > now) continue;
    const participants = Array.isArray(raffle.participants) ? raffle.participants : [];
    const eligible = participants.filter(person => person && person.id != null).map(person => ({
      person,
      weight: Math.max(1, Math.min(1_000_000, Math.floor(Number(person.tickets) || 1)))
    }));
    const total = eligible.reduce((sum, entry) => sum + entry.weight, 0);
    let winner = null;
    if (total > 0) {
      let ticket = crypto.randomInt(total);
      for (const entry of eligible) {
        ticket -= entry.weight;
        if (ticket < 0) { winner = entry.person; break; }
      }
    }
    raffle.winner = winner ? {
      id: String(winner.id), name: String(winner.name || 'Пользователь Telegram'),
      avatarUrl: String(winner.avatarUrl || ''), tickets: Number(winner.tickets) || 1
    } : null;
    raffle.completedAt = new Date(now).toISOString();
    raffle.issued = false;
    raffle.status = winner ? 'awaiting_issuance' : 'ended_empty';
    changed = true;
  }
  if (changed) persistRaffles(raffles);
  return raffles;
}
try { finalizeExpiredRaffles(); }
catch (error) { console.error('Initial raffle finalization failed:', error.message); }
setInterval(() => {
  try { finalizeExpiredRaffles(); }
  catch (error) { console.error('Raffle finalization failed:', error.message); }
}, 5000).unref();
const token = process.env.CRYPTO_PAY_API_TOKEN || '';

function telegramUserFromInitData(initData) {
  const botToken = process.env.BOT_TOKEN || '';
  if (!botToken || typeof initData !== 'string' || !initData) return null;
  const values = new URLSearchParams(initData);
  const receivedHash = values.get('hash');
  if (!receivedHash || !/^[a-f0-9]{64}$/i.test(receivedHash)) return null;
  const authDate = Number(values.get('auth_date'));
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(authDate) || authDate > now + 60 || now - authDate > 86400) return null;
  values.delete('hash');
  const dataCheckString = [...values.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${value}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const calculatedHash = crypto.createHmac('sha256', secret).update(dataCheckString).digest('hex');
  if (!crypto.timingSafeEqual(Buffer.from(receivedHash), Buffer.from(calculatedHash))) return null;
  try { return JSON.parse(values.get('user') || ''); } catch { return null; }
}
function profileFromTelegramUser(user, existing = {}) {
  const telegramId = String(user.id);
  return {
    ...existing,
    id: telegramId,
    telegramId,
    name: [user.first_name, user.last_name].filter(Boolean).join(' ') || 'Пользователь Telegram',
    tag: user.username ? `@${user.username}` : '',
    avatar: String(user.first_name || 'М').slice(0, 1),
    avatarUrl: user.photo_url || '',
    color: existing.color || 'linear-gradient(145deg,#9d8cff,#4f7be8)',
    tickets: Number(existing.tickets) || 0,
    registeredAt: existing.registeredAt || new Date().toISOString().slice(0, 10),
    lastSeenAt: new Date().toISOString(),
    flag: Boolean(existing.flag)
  };
}

function send(res, status, value, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(type.startsWith('application/json') ? JSON.stringify(value) : value);
}
function readBody(req, maxBytes = 8192) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; if (body.length > maxBytes) reject(new Error('Request too large')); });
    req.on('end', () => { try { resolve(JSON.parse(body || '{}')); } catch { reject(new Error('Invalid JSON')); } });
    req.on('error', reject);
  });
}
async function cryptoCall(method, body) {
  const response = await fetch(`${apiBase}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Crypto-Pay-API-Token': token }, body: JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok || !data.ok) throw new Error(data.error?.name || `Crypto Pay API error (${response.status})`);
  return data.result;
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true });
    if (req.method === 'GET' && url.pathname === '/miniapp.css') {
      return send(res, 200, fs.readFileSync(path.join(here, 'miniapp.css'), 'utf8'), 'text/css; charset=utf-8');
    }
    if (req.method === 'GET' && url.pathname === '/miniapp.js') {
      return send(res, 200, fs.readFileSync(path.join(here, 'miniapp.js'), 'utf8'), 'text/javascript; charset=utf-8');
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/telegram-giveaway-miniapp.html')) {
      const adminId = process.env.ADMIN_ID || '';
      const botUsername = process.env.BOT_USERNAME || 'Baby_Gift_app';
      const bootstrap = '<script>window.BABY_GIFT_ADMIN_ID=' + JSON.stringify(adminId) + ';window.BABY_GIFT_BOT_USERNAME=' + JSON.stringify(botUsername) + ';</script>';
      const html = fs.readFileSync(htmlPath, 'utf8').replace('<!-- SERVER_BOOTSTRAP -->', bootstrap);
      return send(res, 200, html, 'text/html; charset=utf-8');
    }
    if (req.method === 'POST' && url.pathname === '/api/profile') {
      const body = await readBody(req);
      const user = telegramUserFromInitData(body.initData);
      if (!user?.id) return send(res, 401, { error: 'Открой приложение через Telegram, чтобы загрузить профиль.' });
      const profile = profileFromTelegramUser(user, profiles[String(user.id)]);
      profiles[String(user.id)] = profile;
      persistProfiles();
      return send(res, 200, { profile });
    }
    if (req.method === 'POST' && url.pathname === '/api/profiles') {
      const body = await readBody(req);
      const user = telegramUserFromInitData(body.initData);
      const adminId = String(process.env.ADMIN_ID || '');
      if (!user?.id) return send(res, 401, { error: 'Требуется открыть приложение через Telegram.' });
      if (!adminId || String(user.id) !== adminId) return send(res, 403, { error: 'Список пользователей доступен только организатору.' });
      const list = Object.values(profiles).map(p => ({
        id: p.id, telegramId: p.telegramId, name: p.name, tag: p.tag,
        avatar: p.avatar, avatarUrl: p.avatarUrl, registeredAt: p.registeredAt, lastSeenAt: p.lastSeenAt
      })).sort((a, b) => String(b.lastSeenAt).localeCompare(String(a.lastSeenAt)));
      return send(res, 200, { profiles: list });
    }
    if (req.method === 'POST' && (url.pathname === '/api/raffles/list' || url.pathname === '/api/raffles/join')) {
      const body = await readBody(req, 3000000);
      const user = telegramUserFromInitData(body.initData);
      if (!user?.id) return send(res, 401, { error: 'Открой Mini App через Telegram, чтобы участвовать.' });
      profiles[String(user.id)] = profileFromTelegramUser(user, profiles[String(user.id)]);
      persistProfiles();
      const raffles = finalizeExpiredRaffles();
      if (url.pathname === '/api/raffles/list') {
        // Saving in the organizer panel makes a raffle visible in the Mini App immediately.
        // Channel posting is a separate announcement step handled by /publish in the bot.
        const visible = raffles.filter(item => item.winner || item.status === 'ended_empty' || (!item.issued && (!item.deadline || new Date(item.deadline).getTime() > Date.now())));
        const adminId = String(process.env.ADMIN_ID || '');
        const adminRaffles = adminId && String(user.id) === adminId ? raffles : undefined;
        return send(res, 200, { raffles: visible, ...(adminRaffles ? { adminRaffles } : {}) });
      }
      const raffle = raffles.find(item => String(item.id) === String(body.raffleId));
      if (!raffle || raffle.winner || raffle.issued || (raffle.deadline && new Date(raffle.deadline).getTime() <= Date.now())) {
        return send(res, 409, { error: 'Этот розыгрыш уже завершён или недоступен.' });
      }
      raffle.participants = Array.isArray(raffle.participants) ? raffle.participants : [];
      const telegramId = String(user.id);
      if (raffle.participants.some(person => String(person.id) === telegramId)) return send(res, 409, { error: 'Ты уже участвуешь в этом розыгрыше.' });
      const profile = profiles[telegramId];
      raffle.participants.push({ id: telegramId, name: profile.name, avatarUrl: profile.avatarUrl || '', tickets: 1 });
      raffle.entries = raffle.participants.length;
      persistRaffles(raffles);
      return send(res, 200, { ok: true, raffle });
    }
    if ((req.method === 'GET' || req.method === 'POST') && url.pathname === '/api/admin/raffles') {
      const body = req.method === 'POST' ? await readBody(req, 3000000) : {};
      const user = telegramUserFromInitData(req.method === 'POST' ? body.initData : url.searchParams.get('initData'));
      const adminId = String(process.env.ADMIN_ID || '');
      if (!user?.id) return send(res, 401, { error: 'Открой Mini App через Telegram.' });
      if (!adminId || String(user.id) !== adminId) return send(res, 403, { error: 'Только организатор может управлять розыгрышами.' });
      const raffles = finalizeExpiredRaffles();
      if (req.method === 'GET') return send(res, 200, { raffles });
      const raffle = body.raffle;
      if (!raffle || !/^[\w-]{1,80}$/.test(String(raffle.id)) || !String(raffle.name || '').trim()) {
        return send(res, 400, { error: 'Не удалось сохранить розыгрыш.' });
      }
      const record = {
        id: String(raffle.id), name: String(raffle.name).slice(0, 100),
        note: String(raffle.note || '').slice(0, 240), type: String(raffle.type || 'box').slice(0, 30),
        photo: typeof raffle.photo === 'string' && raffle.photo.length <= 2600000 ? raffle.photo : '',
        deadline: raffle.deadline || '', durationMinutes: Number(raffle.durationMinutes) || 0,
        resultStyle: raffle.resultStyle === 'avatars' ? 'avatars' : 'tickets',
        createdAt: new Date().toISOString(), published: false, participants: []
      };
      const existing = raffles.findIndex(item => String(item.id) === record.id);
      if (existing >= 0) raffles[existing] = {
        ...raffles[existing], ...record,
        createdAt: raffles[existing].createdAt || record.createdAt,
        published: !!raffles[existing].published,
        publishedAt: raffles[existing].publishedAt || '',
        publishedChannelId: raffles[existing].publishedChannelId || '',
        publishedMessageId: raffles[existing].publishedMessageId || '',
        participants: Array.isArray(raffles[existing].participants) ? raffles[existing].participants : []
      };
      else raffles.unshift(record);
      persistRaffles(raffles.slice(0, 200));
      return send(res, 200, { ok: true, raffle: record });
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/raffles/issue') {
      const body = await readBody(req);
      const user = telegramUserFromInitData(body.initData);
      const adminId = String(process.env.ADMIN_ID || '');
      if (!user?.id) return send(res, 401, { error: 'Открой Mini App через Telegram.' });
      if (!adminId || String(user.id) !== adminId) return send(res, 403, { error: 'Только организатор может управлять выдачей.' });
      const raffles = finalizeExpiredRaffles();
      const raffle = raffles.find(item => String(item.id) === String(body.raffleId));
      if (!raffle?.winner) return send(res, 409, { error: 'У этого розыгрыша пока нет победителя.' });
      if (body.action === 'issue') {
        raffle.issued = true;
        raffle.issuedAt = new Date().toISOString();
        raffle.status = 'issued';
      } else if (body.action === 'reopen') {
        raffle.issued = false;
        raffle.issuedAt = '';
        raffle.status = 'awaiting_issuance';
      } else {
        return send(res, 400, { error: 'Неизвестное действие выдачи.' });
      }
      persistRaffles(raffles);
      return send(res, 200, { ok: true, raffle });
    }
    if (req.method === 'DELETE' && url.pathname === '/api/admin/raffles') {
      const initData = url.searchParams.get('initData') || '';
      const user = telegramUserFromInitData(initData);
      const adminId = String(process.env.ADMIN_ID || '');
      if (!user?.id) return send(res, 401, { error: 'Открой приложение через Telegram.' });
      if (!adminId || String(user.id) !== adminId) return send(res, 403, { error: 'Только организатор может управлять розыгрышами.' });
      const raffleId = url.searchParams.get('id') || '';
      const raffles = readRaffles();
      const remaining = raffles.filter(item => String(item.id) !== raffleId);
      if (remaining.length === raffles.length) return send(res, 404, { error: 'Розыгрыш не найден.' });
      persistRaffles(remaining);
      return send(res, 200, { ok: true });
    }
    if (url.pathname.startsWith('/api/')) {
      if (!token) return send(res, 503, { error: 'Укажи CRYPTO_PAY_API_TOKEN в файле .env и перезапусти сервер.' });
      if (req.method === 'POST' && url.pathname === '/api/create-invoice') {
        const body = await readBody(req);
        const tickets = Number(body.tickets);
        if (!Number.isSafeInteger(tickets) || tickets < 1 || tickets > 100000) return send(res, 400, { error: 'Количество билетов должно быть от 1 до 100000.' });
        const userId = String(body.userId || '').slice(0, 80);
        if (!userId) return send(res, 400, { error: 'Не удалось определить пользователя.' });
        const amount = (tickets * 3 / 100).toFixed(2);
        const nonce = crypto.randomUUID();
        const invoice = await cryptoCall('createInvoice', {
          currency_type: 'fiat', fiat: 'USD', amount,
          description: `${tickets} билет(ов) Baby Gift`,
          payload: nonce,
          expires_in: 3600
        });
        invoices.set(String(invoice.invoice_id), { tickets, userId, amount, createdAt: Date.now() });
        persistInvoices();
        const payUrl = invoice.mini_app_invoice_url || invoice.web_app_invoice_url || invoice.bot_invoice_url;
        if (!payUrl) return send(res, 502, { error: 'CryptoBot не вернул ссылку на оплату.' });
        return send(res, 200, { invoiceId: String(invoice.invoice_id), payUrl });
      }
      if (req.method === 'GET' && url.pathname === '/api/invoice-status') {
        const id = url.searchParams.get('id') || '';
        const record = invoices.get(id);
        if (!record) return send(res, 404, { error: 'Счёт не найден. Создай новый счёт и попробуй снова.' });
        if ((url.searchParams.get('userId') || '') !== record.userId) return send(res, 403, { error: 'Этот счёт принадлежит другому профилю.' });
        const result = await cryptoCall('getInvoices', { invoice_ids: id });
        const invoice = result.find(item => String(item.invoice_id) === id);
        if (!invoice) return send(res, 404, { error: 'CryptoBot не нашёл этот счёт.' });
        if (invoice.status === 'paid' && (invoice.fiat !== 'USD' || Number(invoice.amount) !== Number(record.amount))) return send(res, 409, { error: 'Сумма счёта не совпала; билеты не начислены.' });
        return send(res, 200, { status: invoice.status, ...(invoice.status === 'paid' ? { tickets: record.tickets } : {}) });
      }
      return send(res, 404, { error: 'API route not found' });
    }
    return send(res, 404, 'Not found', 'text/plain; charset=utf-8');
  } catch (error) {
    console.error('Request failed:', error.message);
    return send(res, 502, { error: error.message || 'Не удалось связаться с CryptoBot.' });
  }
});
server.listen(port, '0.0.0.0', () => {
  console.log(`Baby Gift app listening on 0.0.0.0:${port}`);
  console.log(`Crypto Pay mode: ${testnet ? 'testnet' : 'mainnet'}`);
  if (!token) console.log('Set CRYPTO_PAY_API_TOKEN in the hosting environment to enable invoices.');
});
