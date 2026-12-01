import './cryptopay-server.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.DATA_DIR || path.join(here, 'data');
fs.mkdirSync(dataDir, { recursive: true });
const channelsFile = path.join(dataDir, 'telegram-channels.json');
const rafflesFile = path.join(dataDir, 'raffles.json');
const token = process.env.BOT_TOKEN || '';
const adminId = String(process.env.ADMIN_ID || '');
const username = String(process.env.BOT_USERNAME || 'Baby_Gift_app').replace(/^@/, '');
const webAppUrl = process.env.WEBAPP_URL || '';
if (!token) throw new Error('BOT_TOKEN environment variable is required');
if (!/^https:\/\//i.test(webAppUrl)) throw new Error('WEBAPP_URL must be an HTTPS URL from BotHost');
if (!adminId) throw new Error('ADMIN_ID environment variable is required');
const api = `https://api.telegram.org/bot${token}`;
let offset = 0;
let botId = '';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function readJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } }
function saveJson(file, value) { const temp = `${file}.tmp`; fs.writeFileSync(temp, JSON.stringify(value), 'utf8'); fs.renameSync(temp, file); }
function channels() { const value = readJson(channelsFile, []); return Array.isArray(value) ? value : []; }
function readRaffles() { const value = readJson(rafflesFile, { raffles: [] }); return Array.isArray(value.raffles) ? value.raffles : []; }
async function telegram(method, body = {}) {
  const isForm = body instanceof FormData;
  const response = await fetch(`${api}/${method}`, { method: 'POST', ...(isForm ? { body } : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  const data = await response.json();
  if (!response.ok || !data.ok) throw new Error(data.description || `Telegram API ${method} failed`);
  return data.result;
}
const isAdmin = user => String(user?.id || '') === adminId;
async function reply(chatId, text, reply_markup) {
  return telegram('sendMessage', { chat_id: chatId, text, ...(reply_markup ? { reply_markup } : {}) });
}
function channelLabel(channel) { return `${channel.title}${channel.username ? ` · @${channel.username}` : ''}`; }
async function validateChannel(chatId) {
  const chat = await telegram('getChat', { chat_id: chatId });
  const member = await telegram('getChatMember', { chat_id: chat.id, user_id: botId });
  if (!['administrator', 'creator'].includes(member.status) || member.can_post_messages === false) {
    throw new Error('Бот должен быть администратором канала с правом публиковать сообщения.');
  }
  return { id: String(chat.id), title: chat.title || chat.username || String(chat.id), username: chat.username || '', addedAt: new Date().toISOString() };
}
async function addChannel(chatId, replyChatId) {
  const channel = await validateChannel(chatId);
  const list = channels();
  const index = list.findIndex(item => String(item.id) === channel.id);
  if (index >= 0) list[index] = channel; else list.push(channel);
  saveJson(channelsFile, list);
  await reply(replyChatId, `Канал подключён: ${channelLabel(channel)}\nТеперь отправь /publish и выбери розыгрыш.`);
}
function channelKeyboard(raffleId) {
  const list = channels();
  return { inline_keyboard: list.map((channel, i) => [{ text: `Опубликовать · ${channelLabel(channel)}`.slice(0, 60), callback_data: `send:${raffleId}:${i}` }]) };
}
async function showPublishChannels(chatId, raffle) {
  const list = channels();
  if (!list.length) return reply(chatId, 'Сначала добавь канал: добавь бота администратором, затем отправь /addchannel @username.');
  return reply(chatId, `Куда опубликовать «${raffle.name}»?`, channelKeyboard(raffle.id));
}
async function publishRaffle(raffle, channel, chatId) {
  const duration = Number(raffle.durationMinutes) > 0 ? `\nДлительность: ${raffle.durationMinutes} мин.` : '';
  const caption = `🎁 РОЗЫГРЫШ\n\n${raffle.name}${raffle.note ? `\n${raffle.note}` : ''}${duration}\n\nОткрой Baby Gift и нажми «Участвовать».`;
  const openUrl = `https://t.me/${username}?start=raffle_${encodeURIComponent(raffle.id)}`;
  const markup = { inline_keyboard: [[{ text: 'Участвовать', url: openUrl }]] };
  let sent;
  const match = typeof raffle.photo === 'string' && raffle.photo.match(/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/);
  if (match) {
    const mime = match[1] === 'jpeg' ? 'image/jpeg' : `image/${match[1]}`;
    const bytes = Buffer.from(match[2], 'base64');
    if (bytes.length > 1900000) throw new Error('Фото слишком большое для публикации. Загрузи файл до 1.8 МБ.');
    const form = new FormData();
    form.set('chat_id', channel.id);
    form.set('caption', caption.slice(0, 1024));
    form.set('reply_markup', JSON.stringify(markup));
    form.set('photo', new Blob([bytes], { type: mime }), 'prize');
    sent = await telegram('sendPhoto', form);
  } else {
    sent = await telegram('sendMessage', { chat_id: channel.id, text: caption, reply_markup: markup, link_preview_options: { is_disabled: true } });
  }
  const all = readRaffles();
  const index = all.findIndex(item => String(item.id) === String(raffle.id));
  if (index >= 0) {
    all[index] = { ...all[index], published: true, publishedAt: new Date().toISOString(), publishedChannelId: channel.id, publishedMessageId: sent.message_id };
    saveJson(rafflesFile, { raffles: all });
  }
  await reply(chatId, `Пост опубликован в канале «${channel.title}».`);
}
async function showChannels(chatId) {
  const list = channels();
  if (!list.length) return reply(chatId, 'Список пуст. Добавь бота администратором канала и отправь /addchannel @username.');
  const keyboard = list.map((channel, i) => [{ text: `${channel.title}${channel.username ? ` · @${channel.username}` : ''}`.slice(0, 52), callback_data: `noop:${i}` }, { text: 'Отключить', callback_data: `remove:${i}` }]);
  return reply(chatId, 'Подключённые каналы. Для нового отправь /addchannel @username.', { inline_keyboard: keyboard });
}
async function handleMessage(message) {
  if (!message?.text && !message?.forward_origin) return;
  const raw = String(message.text || '').trim();
  const command = raw.split(/\s+/, 1)[0].split('@')[0].toLowerCase();
  const forwardedChat = message.forward_origin?.chat || message.forward_from_chat;
  if (forwardedChat && isAdmin(message.from)) {
    try { await addChannel(forwardedChat.username || String(forwardedChat.id), message.chat.id); }
    catch (error) { await reply(message.chat.id, `Не удалось подключить канал: ${error.message}`); }
    return;
  }
  if (command === '/start' || command === '/app') {
    const raffleMatch = raw.match(/^\/start(?:@\w+)?\s+raffle_([\w-]+)/i);
    const url = new URL(webAppUrl);
    if (raffleMatch) url.searchParams.set('raffle', raffleMatch[1]);
    await telegram('sendMessage', { chat_id: message.chat.id, text: 'Добро пожаловать в Baby Gift. Открой приложение, чтобы посмотреть розыгрыши и участвовать.', reply_markup: { inline_keyboard: [[{ text: 'Открыть Baby Gift', web_app: { url: url.toString() } }]] } });
    return;
  }
  if (command === '/help') return reply(message.chat.id, 'Команды организатора:\n/addchannel @username — подключить канал\n/channels — список каналов\n/publish — выбрать розыгрыш и опубликовать пост\n/admin — открыть панель организатора.');
  if (!['/admin', '/channel', '/channels', '/addchannel', '/publish'].includes(command)) return;
  if (!isAdmin(message.from)) return reply(message.chat.id, 'Эта команда доступна только организатору.');
  if (command === '/admin') return telegram('sendMessage', { chat_id: message.chat.id, text: `Панель организатора Baby Gift (@${username})`, reply_markup: { inline_keyboard: [[{ text: 'Открыть админку', web_app: { url: webAppUrl } }]] } });
  if (command === '/channel' || command === '/channels') return showChannels(message.chat.id);
  if (command === '/addchannel') {
    const target = raw.split(/\s+/)[1] || forwardedChat?.username || (forwardedChat?.id ? String(forwardedChat.id) : '');
    if (!target) return reply(message.chat.id, 'Сначала добавь бота администратором канала с правом публикации, затем отправь /addchannel @username или перешли сюда сообщение из канала.');
    try { await addChannel(target.startsWith('@') || /^-?\d+$/.test(target) ? target : `@${target}`, message.chat.id); }
    catch (error) { await reply(message.chat.id, `Не удалось подключить канал: ${error.message}`); }
    return;
  }
  if (command === '/publish') {
    const list = readRaffles();
    if (!list.length) return reply(message.chat.id, 'Пока нет розыгрышей. Сначала создай его в админке Mini App, затем нажми /publish в боте.');
    const keyboard = list.slice(0, 30).map(raffle => [{ text: `${raffle.published ? '↻ ' : ''}${raffle.name}`.slice(0, 60), callback_data: `raffle:${raffle.id}` }]);
    return reply(message.chat.id, 'Выбери розыгрыш для публикации:', { inline_keyboard: keyboard });
  }
}
async function handleCallback(query) {
  if (!query?.id) return;
  try { await telegram('answerCallbackQuery', { callback_query_id: query.id }); } catch {}
  if (!isAdmin(query.from)) return;
  const data = String(query.data || '');
  const chatId = query.message?.chat?.id;
  if (!chatId) return;
  if (data.startsWith('raffle:')) {
    const id = data.slice('raffle:'.length);
    const raffle = readRaffles().find(item => String(item.id) === id);
    if (!raffle) return reply(chatId, 'Розыгрыш не найден. Создай его заново в приложении и отправь /publish.');
    return showPublishChannels(chatId, raffle);
  }
  if (data.startsWith('send:')) {
    const [, id, indexText] = data.split(':');
    const raffle = readRaffles().find(item => String(item.id) === id);
    const channel = channels()[Number(indexText)];
    if (!raffle || !channel) return reply(chatId, 'Розыгрыш или канал больше не доступен. Отправь /publish и попробуй снова.');
    try { await publishRaffle(raffle, channel, chatId); }
    catch (error) { await reply(chatId, `Не удалось опубликовать пост: ${error.message}`); }
    return;
  }
  if (data.startsWith('remove:')) {
    const index = Number(data.slice('remove:'.length));
    const list = channels();
    if (Number.isInteger(index) && list[index]) { const [removed] = list.splice(index, 1); saveJson(channelsFile, list); await reply(chatId, `Канал отключён: ${removed.title}`); }
    return showChannels(chatId);
  }
}
async function handle(update) {
  offset = Math.max(offset, Number(update.update_id) + 1);
  if (update.message) return handleMessage(update.message);
  if (update.callback_query) return handleCallback(update.callback_query);
}
async function configureMenu() {
  try { await telegram('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Baby Gift', web_app: { url: webAppUrl } } }); }
  catch (error) { console.error('Menu button setup failed:', error.message); }
}
async function poll() {
  while (true) {
    try {
      const updates = await telegram('getUpdates', { offset, timeout: 50, allowed_updates: ['message', 'callback_query'] });
      for (const update of updates) {
        try { await handle(update); } catch (error) { console.error('Update handling failed:', error.message); }
      }
    } catch (error) {
      console.error('Telegram polling failed:', error.message);
      await sleep(3000);
    }
  }
}
console.log(`Telegram bot @${username} starting; admin ID configured.`);
try { botId = String((await telegram('getMe')).id); } catch (error) { console.error('Bot identity lookup failed:', error.message); }
await configureMenu();
await poll();
