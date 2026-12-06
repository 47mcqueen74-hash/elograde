// ELOGRADE — сервер мини-приложения в Telegram.
// Вход только через Steam. Внутри Telegram вход держится на подписанном токене (заголовок X-Auth), без cookie.
// Хранение: Postgres (DATABASE_URL, например бесплатный Neon) или файл data/db.json для запуска на своём компьютере.
// Запуск: npm install && npm start   (настройки — в .env, см. .env.example)
'use strict';
require('dotenv').config();
const express = require('express');
const cookieSession = require('cookie-session');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = +process.env.PORT || 3000;
const BASE = (process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const STEAM_KEY = process.env.STEAM_API_KEY || '';
const FACEIT_KEY = process.env.FACEIT_API_KEY || '';
const LEETIFY_KEY = process.env.LEETIFY_API_KEY || '';
const SECRET = process.env.SESSION_SECRET || '';
const DATABASE_URL = process.env.DATABASE_URL || '';
const ADMIN = String(process.env.ADMIN_STEAM_ID || '').trim(); // Steam ID админа: его ID на ELOGRADE — 000001
if (!SECRET || SECRET.length < 24) { console.error('Задай SESSION_SECRET (минимум 24 символа)'); process.exit(1); }
if (!BOT_TOKEN) console.log('  ! нет BOT_TOKEN — бот не будет присылать кнопку приложения');

/* ---------------- хранилище ---------------- */
const COLS = ['mates', 'teams', 'praks', 'tours'];
const EXTRA = ['tregs', 'brackets', 'apps', 'squads', 'looks', 'sqans', 'tmsg'];
const ALL = ['users', ...COLS, ...EXTRA, 'tres']; // tres — результаты матчей, ждут подтверждения организатора
const DB = {}; for (const c of ALL) DB[c] = {};

let pg = null;
const DB_FILE = path.join(__dirname, 'data', 'db.json');
let saveT = null;
function writeFileNow() {
  clearTimeout(saveT); saveT = null;
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
  fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(DB));
  fs.renameSync(DB_FILE + '.tmp', DB_FILE);
}
function saveFile() { clearTimeout(saveT); saveT = setTimeout(writeFileNow, 300); }
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { if (!pg && saveT) writeFileNow(); process.exit(0); });
// Запись: память сразу, база — в фоне. Ошибка базы пишется в лог.
function put(col, id, val) {
  DB[col][id] = val;
  if (pg) pg.query('INSERT INTO kv (k, v) VALUES ($1, $2) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v', [`${col}/${id}`, val]).catch(e => console.error('db put', e.message));
  else saveFile();
}
function del(col, id) {
  delete DB[col][id];
  if (pg) pg.query('DELETE FROM kv WHERE k = $1', [`${col}/${id}`]).catch(e => console.error('db del', e.message));
  else saveFile();
}
async function loadDB() {
  if (DATABASE_URL) {
    const { Pool } = require('pg');
    pg = new Pool({ connectionString: DATABASE_URL, ssl: /localhost|127\.0\.0\.1/.test(DATABASE_URL) ? false : { rejectUnauthorized: false }, max: 4 });
    await pg.query('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v JSONB NOT NULL)');
    const r = await pg.query('SELECT k, v FROM kv');
    for (const row of r.rows) {
      const i = row.k.indexOf('/'); const col = row.k.slice(0, i), id = row.k.slice(i + 1);
      if (DB[col]) DB[col][id] = row.v;
    }
    console.log(`База Postgres: ${r.rows.length} записей`);
  } else {
    try { const j = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); for (const c of ALL) DB[c] = j[c] || {}; } catch (e) { /* новая база */ }
    console.log('  ! нет DATABASE_URL — анкеты пишутся в файл data/db.json (на Render он стирается при перезапуске)');
  }
}

/* ---------------- ID на ELOGRADE: по порядку, 000001–999999 ---------------- */
const pad6 = n => String(n).padStart(6, '0');
function nextEid() {
  let max = 0;
  for (const u of Object.values(DB.users)) if (u && /^\d{6}$/.test(u.eid || '')) max = Math.max(max, +u.eid);
  if (max >= 999999) throw new Error('Закончились ID');
  return pad6(max + 1);
}

/* ---------------- вход: токен Steam ---------------- */
const sign = s => crypto.createHmac('sha256', SECRET).update(s).digest('base64url');
const authToken = sid => { const s = `${sid}.${Date.now() + 90 * 24 * 3600e3}`; return `${s}.${sign(s)}`; };
function tokenSid(tok) {
  const m = /^(\d{17})\.(\d{10,16})\.([\w-]{43})$/.exec(String(tok || ''));
  if (!m) return null;
  const s = `${m[1]}.${m[2]}`;
  if (!crypto.timingSafeEqual(Buffer.from(sign(s)), Buffer.from(m[3])) || +m[2] < Date.now()) return null;
  // после «Выйти» старые токены этого игрока больше не действуют
  const lo = (DB.users[m[1]] || {}).loAt || 0; if (+m[2] - 90 * 24 * 3600e3 < lo) return null;
  return m[1];
}
function who(req) {
  const t = req.get('x-auth');
  if (t) return tokenSid(t);
  return (req.session && req.session.sid) || null;
}

/* ---------------- внешние API ---------------- */
async function getJSON(url, headers = {}) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(url, { headers, signal: ctl.signal });
    if (!r.ok) return { _status: r.status };
    return await r.json();
  } catch (e) { return { _status: 0 }; } finally { clearTimeout(t); }
}
async function steamProfile(id) {
  if (!STEAM_KEY) return {};
  const j = await getJSON(`https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v2/?key=${STEAM_KEY}&steamids=${id}`);
  const p = j && j.response && j.response.players && j.response.players[0];
  return p ? { name: String(p.personaname || '').slice(0, 32), avatar: String(p.avatarfull || p.avatarmedium || '') } : {};
}
async function faceitStats(id) {
  if (!FACEIT_KEY) return null;
  const H = { Authorization: 'Bearer ' + FACEIT_KEY };
  const p = await getJSON(`https://open.faceit.com/data/v4/players?game=cs2&game_player_id=${id}`, H);
  if (!p || !p.player_id) return null;
  const g = (p.games && p.games.cs2) || {};
  const st = await getJSON(`https://open.faceit.com/data/v4/players/${p.player_id}/stats/cs2`, H);
  const L = (st && st.lifetime) || {};
  const num = v => (v === undefined || v === null || v === '' ? null : +v);
  return {
    nick: String(p.nickname || '').slice(0, 32), elo: num(g.faceit_elo), lvl: num(g.skill_level),
    kd: num(L['Average K/D Ratio']), wr: num(L['Win Rate %']), hs: num(L['Average Headshots %']), m: num(L['Matches']),
  };
}
async function leetifyStats(id) {
  const H = LEETIFY_KEY ? { _leetify_key: LEETIFY_KEY } : {};
  const j = await getJSON(`https://api-public.cs-prod.leetify.com/v3/profile?steam64_id=${id}`, H);
  if (!j || j._status !== undefined || !j.ranks) return null;
  const comp = (j.ranks.competitive || []).map(c => +c.rank).filter(r => r >= 1 && r <= 18);
  return {
    premier: j.ranks.premier ? +j.ranks.premier : null,
    mmAvg: comp.length ? Math.round(comp.reduce((a, b) => a + b, 0) / comp.length) - 1 : null,
  };
}
async function refreshUser(uid) {
  const u = Object.assign({ id: uid }, DB.users[uid] || {});
  if (uid === ADMIN) u.eid = '000001'; else if (!u.eid || u.eid === '000000' || (ADMIN && u.eid === '000001')) u.eid = nextEid();
  const [prof, fc, lt] = await Promise.all([steamProfile(uid), faceitStats(uid), leetifyStats(uid)]);
  if (prof.name) u.sname = prof.name; // ник из Steam не используем, его указывают при регистрации
  u.name = dname(u);
  if (prof.avatar) u.avatar = prof.avatar;
  u.stats = { faceit: fc, premier: lt ? lt.premier : null, mmAvg: lt ? lt.mmAvg : null, leetify: !!lt };
  u.statsAt = Date.now();
  put('users', uid, u);
  if (uid === ADMIN) seedFirstTour();
  return u;
}
// первые 100 ID на ELOGRADE — олды: медаль и звание OLD, которое можно показывать перед ником
const isOld = u => { const n = parseInt((u && u.eid) || '', 10); return n >= 1 && n <= 100; };
const dname = u => (u && u.nick ? (isOld(u) && u.oldTag ? 'OLD | ' : '') + u.nick : '');
function syncNick(uid) {
  const u = DB.users[uid]; if (!u) return; const nick = dname(u);
  for (const [cap, sq] of Object.entries(DB.squads)) {
    let ch = false; const fix = p => { if (p && p.eid === u.eid && p.nick !== nick) { ch = true; return Object.assign({}, p, { nick }); } return p; };
    const n = Object.assign({}, sq, { players: (sq.players || []).map(fix), subs: (sq.subs || []).map(fix), coach: sq.coach ? fix(sq.coach) : sq.coach });
    if (ch) put('squads', cap, n);
  }
  for (const col of ['mates', 'teams']) { const d = DB[col][uid]; if (d && d.nick != null && d.nick !== nick) put(col, uid, Object.assign({}, d, { nick })); }
}
const bigAv = a => (/^https:\/\//.test(a || '') ? String(a).replace(/_medium\.jpg$/, '_full.jpg') : '');
const publicUser = (uid, u) => u && ({ id: uid, eid: u.eid || '', name: dname(u), nick: u.nick || '', old: isOld(u), oldTag: !!u.oldTag, avatar: bigAv(u.avatar), tg: u.tgu || '', needNick: !u.nick, steamName: u.sname || u.name || '', stats: u.stats || null });

/* ---------------- приложение ---------------- */
const app = express();
app.set('trust proxy', 1);
app.use((req, res, next) => { res.set('X-Content-Type-Options', 'nosniff'); res.set('Referrer-Policy', 'same-origin'); next(); });
app.use((req, res, next) => (/^\/api\/(tregs|brackets|apps|squads|tmsg)$/.test(req.path) ? next() : express.json({ limit: '20kb' })(req, res, next)));
app.use(cookieSession({ name: 'elg', keys: [SECRET], maxAge: 30 * 24 * 3600e3, sameSite: 'lax', secure: BASE.startsWith('https://'), httpOnly: true }));

const hits = new Map();
function limit(req, res, next) {
  // счёт в сетке организатор вводит часто, поэтому для сеток свой, более высокий лимит
  const br = req.path === '/api/brackets', k = (who(req) || req.ip) + (br ? ':br' : ''); const now = Date.now();
  const a = (hits.get(k) || []).filter(t => now - t < 60e3); a.push(now); hits.set(k, a);
  if (a.length > (br ? 150 : 20)) return res.status(429).json({ error: 'Слишком часто, подожди минуту' });
  next();
}
setInterval(() => { const now = Date.now(); for (const [k, a] of hits) if (!a.length || now - a[a.length - 1] > 60e3) hits.delete(k); }, 5 * 60e3).unref();
const NEED = 'Войди через Steam';

/* ---- Steam OpenID 2.0 ---- */
const OPENID = 'https://steamcommunity.com/openid/login';
app.get('/auth/steam', (req, res) => {
  const q = new URLSearchParams({
    'openid.ns': 'http://specs.openid.net/auth/2.0',
    'openid.mode': 'checkid_setup',
    'openid.return_to': `${BASE}/auth/steam/return`,
    'openid.realm': BASE,
    'openid.identity': 'http://specs.openid.net/auth/2.0/identifier_select',
    'openid.claimed_id': 'http://specs.openid.net/auth/2.0/identifier_select',
  });
  res.redirect(`${OPENID}?${q}`);
});
app.get('/auth/steam/return', async (req, res) => {
  try {
    const q = req.query;
    if (q['openid.mode'] !== 'id_res') return res.redirect('/');
    if (String(q['openid.return_to'] || '').split('?')[0] !== `${BASE}/auth/steam/return`) return res.status(400).send('Неверный адрес возврата');
    if (q['openid.op_endpoint'] !== OPENID) return res.status(400).send('Неверный провайдер');
    const m = /^https:\/\/steamcommunity\.com\/openid\/id\/(\d{17})$/.exec(String(q['openid.claimed_id'] || ''));
    if (!m) return res.status(400).send('Неверный Steam ID');
    // Steam должен подписать и claimed_id, и identity, иначе ответ можно подделать
    const signed = String(q['openid.signed'] || '').split(',');
    if (q['openid.identity'] !== q['openid.claimed_id'] || !['claimed_id', 'identity', 'return_to', 'response_nonce'].every(f => signed.includes(f))) return res.status(400).send('Неверный ответ Steam');
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (k.startsWith('openid.')) body.set(k, String(v));
    body.set('openid.mode', 'check_authentication');
    const r = await fetch(OPENID, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
    if (!/is_valid\s*:\s*true/.test(await r.text())) return res.status(401).send('Steam не подтвердил вход');
    const steamId = m[1];
    req.session.sid = steamId;
    await refreshUser(steamId);
    res.redirect('/#auth=' + authToken(steamId));
  } catch (e) { console.error(e); res.status(500).send('Ошибка входа, попробуй ещё раз'); }
});
app.post('/auth/logout', (req, res) => {
  const uid = who(req); if (uid && DB.users[uid]) put('users', uid, Object.assign({}, DB.users[uid], { loAt: Date.now() }));
  req.session = null; res.json({ ok: true });
});

/* ---- обязательная подписка на канал ---- */
const SUB_CHAT = process.env.SUB_CHANNEL || '@elograde';
const SUB_URL = 'https://t.me/' + SUB_CHAT.replace(/^@/, '');
const subCache = new Map();
let subBroken = false;
async function isSub(tgId, fresh) {
  if (!BOT_TOKEN || !tgId) return true;
  const c = subCache.get(tgId);
  if (!fresh && c && Date.now() - c.at < 5 * 60 * 1000) return c.ok;
  const j = await tgApi('getChatMember', { chat_id: SUB_CHAT, user_id: tgId }).catch(() => ({}));
  if (!j.ok) {
    if (!subBroken) {
      subBroken = true; console.error('  ! подписку не проверить:', j.description, '— добавь бота админом в канал', SUB_CHAT);
      const at = (DB.users[ADMIN] || {}).tgid;
      if (at) tgApi('sendMessage', { chat_id: at, text: `⚠️ Не могу проверить подписку на ${SUB_CHAT}: ${j.description || 'ошибка Telegram'}.\n\nДобавь этого бота администратором в канал ${SUB_CHAT}. Пока не добавишь, бот пускает всех без подписки.` }).catch(() => {});
    }
    return true;
  }
  subBroken = false;
  const st = j.result && j.result.status;
  const ok = st === 'creator' || st === 'administrator' || st === 'member' || (st === 'restricted' && j.result.is_member);
  subCache.set(tgId, { ok, at: Date.now() });
  if (subCache.size > 50000) subCache.clear();
  return ok;
}
const SUB_FREE = /^\/api\/(sub|me\/tg|logout)$/;
app.use('/api', async (req, res, next) => {
  if (req.method === 'GET' || SUB_FREE.test(req.baseUrl + req.path)) return next();
  const uid = who(req); const t = uid && DB.users[uid] && DB.users[uid].tgid;
  if (t && !(await isSub(t))) return res.status(403).json({ error: 'Сначала подпишись на канал ' + SUB_CHAT, needSub: true, url: SUB_URL });
  next();
});
app.post('/api/sub', limit, express.json({ limit: '10kb' }), async (req, res) => {
  const t = tgUserFromInit(req.body && req.body.init); if (!t) return res.json({ ok: true });
  res.json({ ok: await isSub(t.id, !!(req.body && req.body.fresh)), url: SUB_URL, chat: SUB_CHAT });
});

/* ---- API ---- */
/* свой ник на ELOGRADE: спрашивается после входа через Steam, меняется в профиле */
app.post('/api/me/tgname', limit, express.json({ limit: '2kb' }), (req, res) => {
  const uid = who(req); if (!uid) return res.status(401).json({ error: NEED });
  const tg = String((req.body && req.body.tg) || '').trim().replace(/^@/, '').replace(/^https?:\/\/t\.me\//i, '');
  if (tg && !/^[A-Za-z0-9_]{4,32}$/.test(tg)) return res.status(400).json({ error: 'Юзернейм Telegram: 4–32 символа, латиница, цифры и _' });
  const u = Object.assign({}, DB.users[uid] || {}, { tgu: tg, tguManual: true });
  put('users', uid, u);
  for (const [cap, sq] of Object.entries(DB.squads)) {
    let ch = false; const fix = p => { if (p && p.eid === u.eid && p.tg !== tg) { ch = true; return Object.assign({}, p, { tg }); } return p; };
    const n = Object.assign({}, sq, { players: (sq.players || []).map(fix), subs: (sq.subs || []).map(fix), coach: sq.coach ? fix(sq.coach) : sq.coach });
    if (ch) { if (cap === uid) n.tg = tg; put('squads', cap, n); }
  }
  res.json({ ok: true, user: publicUser(uid, u) });
});
app.post('/api/me/nick', limit, express.json({ limit: '2kb' }), (req, res) => {
  const uid = who(req); if (!uid) return res.status(401).json({ error: NEED });
  const nick = String((req.body && req.body.nick) || '').replace(/\s+/g, ' ').trim();
  if (nick.length < 2 || nick.length > 24) return res.status(400).json({ error: 'Ник от 2 до 24 символов' });
  if (!/^[\p{L}\p{N} _.\-]+$/u.test(nick)) return res.status(400).json({ error: 'Только буквы, цифры, пробел и знаки _ . -' });
  if (/^old\s*\|/i.test(nick)) return res.status(400).json({ error: 'Звание OLD включается в профиле, писать его в нике не нужно' });
  const u = Object.assign({}, DB.users[uid] || {}, { nick }); u.name = dname(u);
  put('users', uid, u); syncNick(uid);
  res.json({ ok: true, user: publicUser(uid, u) });
});
app.post('/api/me/oldtag', limit, express.json({ limit: '1kb' }), (req, res) => {
  const uid = who(req); if (!uid) return res.status(401).json({ error: NEED });
  const u0 = DB.users[uid]; if (!isOld(u0)) return res.status(403).json({ error: 'Звание OLD есть только у первых 100 игроков' });
  const u = Object.assign({}, u0, { oldTag: !!(req.body && req.body.on) }); u.name = dname(u);
  put('users', uid, u); syncNick(uid);
  res.json({ ok: true, user: publicUser(uid, u) });
});
app.get('/api/me', async (req, res) => {
  const uid = who(req);
  if (!uid) return res.json({ user: null });
  let u = DB.users[uid];
  if (!u || !u.statsAt || Date.now() - u.statsAt > 6 * 3600e3) u = await refreshUser(uid);
  res.json({ user: publicUser(uid, u) });
});
app.post('/api/me/refresh', limit, async (req, res) => {
  const uid = who(req); if (!uid) return res.status(401).json({ error: NEED });
  const u = DB.users[uid];
  if (u && u.statsAt && Date.now() - u.statsAt < 60e3) return res.json({ user: publicUser(uid, u) });
  res.json({ user: publicUser(uid, await refreshUser(uid)) });
});

const today = () => new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);
app.get('/api/all', (req, res) => {
  const out = {}, me = who(req);
  for (const c of COLS) {
    out[c] = Object.entries(DB[c]).map(([id, x]) => {
      const u = DB.users[id] || {};
      const f = u.stats && u.stats.faceit;
      return Object.assign({}, x, { _id: id, st: x.plat === 'faceit' && f ? { kd: f.kd, wr: f.wr, hs: f.hs, m: f.m } : null });
    }).filter(x => (c === 'praks' || c === 'tours') ? (!x.date || x.date >= today()) : true);
    // ссылку турнира видят только организатор и записавшиеся команды
    if (c === 'tours') for (const x of out[c]) if (x.plink && x._id !== me && !(me && DB.tregs[me] && DB.tregs[me].regs && DB.tregs[me].regs[x._id])) delete x.plink;
  }
  for (const c of EXTRA) out[c] = Object.entries(DB[c]).map(([id, x]) => Object.assign({}, x, { _id: id }));
  // чат команды видят только её участники, заявки — только отправивший и тот, кому они отправлены
  out.tmsg = out.tmsg.map(x => Object.assign({}, x, { msgs: me ? (x.msgs || []).filter(m => inTeam(me, m.c)) : [] })).filter(x => x.msgs.length);
  out.apps = out.apps.map(x => {
    if (x._id === me) return x;
    const to = {}; if (me && x.to && x.to[me]) to[me] = x.to[me];
    return Object.keys(to).length ? { _id: x._id, to, ts: x.ts } : null;
  }).filter(Boolean);
  res.json(out);
});

// очистка входных данных: только известные поля, строки и числа с ограничениями
const S = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
const N = (v, lo, hi) => { if (v === '' || v == null) return ''; const x = Math.round(+v); return Number.isFinite(x) && x >= lo && x <= hi ? x : ''; };
const ONE = (v, list) => (list.includes(v) ? v : '');
const MANY = (v, list) => (Array.isArray(v) ? [...new Set(v.filter(x => list.includes(x)))] : []);
const TG = v => S(v, 40).replace(/^https?:\/\/t\.me\//i, '').replace(/^@/, '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 32);
const ROLES = ['AWP', 'Entry', 'Rifler', 'Lurker', 'Support', 'IGL', 'Anchor'];
const HM = v => (typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : '');
// график: { "0".."6" (Пн..Вс): ["14:00-16:00", "20:00-00:00"] }
function cleanSched(v) {
  const o = {}; if (!v || typeof v !== 'object') return o;
  for (let d = 0; d < 7; d++) {
    const a = Array.isArray(v[d]) ? v[d] : [];
    const r = a.slice(0, 6).filter(x => typeof x === 'string' && /^\d\d:\d\d-\d\d:\d\d$/.test(x) && HM(x.slice(0, 5)) && HM(x.slice(6)));
    if (r.length) o[d] = r;
  }
  return o;
}
function clean(col, b, u) {
  const o = { tg: TG(b.tg) };
  if (o.tg.length < 4) throw new Error('Укажи Telegram-юзернейм');
  o.desc = S(b.desc, 400);
  const plat = col === 'tours' ? '' : ONE(b.plat, ['faceit', 'mm', 'premier']);
  o.plat = plat;
  const nick = dname(u).slice(0, 30);
  if (col === 'praks' && !plat) throw new Error('Выбери платформу');
  if (col !== 'tours' && col !== 'praks') {
    const st = (u && u.stats) || {};
    o.ver = false;
    if (plat === 'faceit') {
      if (st.faceit && st.faceit.elo) { o.elo = st.faceit.elo; o.calib = false; o.fnick = st.faceit.nick; o.ver = true; }
      else { o.calib = !!b.calib; o.elo = o.calib ? '' : N(b.elo, 100, 5000); o.fnick = ''; if (!o.calib && o.elo === '') throw new Error('Укажи ELO или отметь калибровку'); }
    } else if (plat === 'mm') {
      if (st.mmAvg != null) { o.rank = st.mmAvg; o.ver = true; } else { o.calib = !!b.calib; o.rank = o.calib ? '' : N(b.rank, 0, 17); if (!o.calib && o.rank === '') throw new Error('Выбери звание'); }
    } else if (plat === 'premier') {
      if (st.premier) { o.mmr = st.premier; o.ver = true; } else { o.calib = !!b.calib; o.mmr = o.calib ? '' : N(b.mmr, 0, 40000); if (!o.calib && o.mmr === '') throw new Error('Укажи рейтинг'); }
    } else throw new Error('Выбери платформу');
    o.age = N(b.age, 10, 60);
  }
  if (col === 'mates') { o.nick = nick; o.role = ONE(b.role, ROLES) || 'Rifler'; }
  if (col === 'teams') {
    o.kind = ONE(b.kind, ['player', 'team']) || 'player';
    if (o.kind === 'team') { o.name = S(b.name, 24); if (!o.name) throw new Error('Название команды'); } else o.nick = nick;
    o.roles = MANY(b.roles, ROLES);
    o.rcnt = {}; if (o.kind === 'team' && b.rcnt && typeof b.rcnt === 'object') for (const r of o.roles) { const n = N(b.rcnt[r], 1, 5); if (n > 1) o.rcnt[r] = n; } o.sched = cleanSched(b.sched); o.time = Object.keys(o.sched).length ? '' : S(b.time, 30);
  }
  if (col === 'praks') {
    o.date = /^\d{4}-\d{2}-\d{2}$/.test(b.date) ? b.date : ''; o.time = HM(b.time);
    if (o.date && o.date < today()) throw new Error('Укажи дату не раньше сегодняшней');
    if (o.date && o.date > maxDate()) throw new Error('Дата слишком далеко, максимум на 2 года вперёд');
    if (!o.date) o.time = '';
    o.team = S(b.team, 24); if (!o.team) throw new Error('Название команды');
    o.fmt = ONE(b.fmt, ['BO1', 'BO3', 'BO5', 'BO7', '30 раундов', 'Только CT/T']) || 'BO1';
  }
  if (col === 'tours') {
    o.date = /^\d{4}-\d{2}-\d{2}$/.test(b.date) ? b.date : ''; o.time = o.date ? HM(b.time) : '';
    if (o.date && o.date < today()) throw new Error('Укажи дату не раньше сегодняшней');
    if (o.date && o.date > maxDate()) throw new Error('Дата слишком далеко, максимум на 2 года вперёд');
    o.name = S(b.name, 30); if (!o.name) throw new Error('Название турнира');
    o.fmt = ONE(b.fmt, ['5×5', '2×2', '1×1', 'Микс 5×5']) || '5×5';
    o.sys = ONE(b.sys, SYSL) || 'se';
    const BOK = { se: ['m', 'sf', 'f'], de: ['op', 'ub', 'lb', 'gf'], sw: ['m', 'dec', 'po', 'f'], gp: ['g', 'po', 'f'], rr: ['m'] }[o.sys];
    o.bos = {}; for (const k of BOK) o.bos[k] = ONE((b.bos || {})[k], k === 'f' || k === 'gf' ? ['BO1', 'BO3', 'BO5', 'BO7'] : ['BO1', 'BO3', 'BO5']) || 'BO1';
    o.bo = o.bos[BOK[0]];
    o.slots = N(b.slots, 2, 10000000); if (o.slots === '') o.slots = 16; o.prize = S(b.prize, 30);
    if (o.sys === 'rr' && o.slots > 16) throw new Error('Для круговой системы — до 16 команд');
    o.minT = N(b.minT, 2, BRMAX); if (o.minT !== '' && o.minT > o.slots) throw new Error('Минимум команд больше лимита');
    o.auto = true; // сетка всегда собирается сама после регистрации
    if (o.auto) {
      o.regd = /^\d{4}-\d{2}-\d{2}$/.test(b.regd) ? b.regd : ''; o.regt = HM(b.regt) || '23:59';
      if (!o.regd || o.regd < today()) throw new Error('Укажи, до какого дня идёт регистрация');
      if (o.regd > maxDate()) throw new Error('Дата слишком далеко, максимум на 2 года вперёд');
      if (o.date && o.regd > o.date) throw new Error('Регистрация должна закончиться до турнира');
    }
    for (const k of ['efmin', 'efmax']) o[k] = N(b[k], 0, 5000);
    for (const k of ['emmin', 'emmax']) o[k] = N(b[k], 0, 17);
    for (const k of ['epmin', 'epmax']) o[k] = N(b[k], 0, 40000);
    o.plink = S(b.plink, 200).replace(/^http:\/\//i, 'https://'); if (o.plink && !/^https:\/\//i.test(o.plink)) o.plink = 'https://' + o.plink;
    if (o.plink && !/^https:\/\/[^\s.]+\.\S+$/i.test(o.plink)) throw new Error('Проверь ссылку, например twitch.tv/elograde');
    o.srv = ONE(b.srv, ['fastcup', 'cybershoke', 'faceit', 'own']) || 'fastcup';
  }
  o.ts = Date.now();
  return o;
}
for (const col of COLS) {
  app.post(`/api/${col}`, limit, (req, res) => {
    const uid = who(req); if (!uid) return res.status(401).json({ error: NEED });
    if (!(DB.users[uid] || {}).nick) return res.status(400).json({ error: 'Сначала укажи ник' });
    try { put(col, uid, clean(col, req.body || {}, DB.users[uid])); res.json({ ok: true }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
  app.delete(`/api/${col}`, limit, (req, res) => {
    const uid = who(req); if (!uid) return res.status(401).json({ error: NEED });
    del(col, uid); res.json({ ok: true });
  });
}

/* ---- заявки в команды, запись на турниры, сетки ---- */
const STEAM_URL = /^https?:\/\/(www\.)?steamcommunity\.com\/(id\/[\w-]{2,64}|profiles\/\d{17})\/$/i;
const BRMAX = 8192; // больше команд в одну сетку не собираем
const maxDate = () => new Date(Date.now() + 730 * 864e5).toISOString().slice(0, 10);
const SYSL = ['se', 'de', 'sw', 'gp', 'rr'];
const ID = v => (typeof v === 'string' && /^[A-Za-z0-9_:-]{1,40}$/.test(v) ? v : null);
const squadEids = sq => [...((sq && sq.players) || []), ...((sq && sq.subs) || []), ...(sq && sq.coach ? [sq.coach] : [])].map(p => p && p.eid).filter(Boolean);
const squadHas = (cap, eid) => !!eid && squadEids(DB.squads[cap]).includes(eid);
const inTeam = (uid, cap) => uid === cap ? !!DB.squads[cap] : (squadHas(cap, (DB.users[uid] || {}).eid) && answerOf(uid, cap) === 'yes');
const answerOf = (uid, cap) => ((DB.sqans[uid] || {}).a || {})[cap];
const uidByEid = eid => Object.keys(DB.users).find(k => DB.users[k] && DB.users[k].eid === eid) || null;
function cleanExtra(col, b, id) {
  if (col === 'apps') {
    const to = {}; let n = 0;
    for (const [k, v] of Object.entries((b && b.to) || {})) {
      if (++n > 30) break; if (!ID(k) || k === id || !v) continue;
      const tg = TG(v.tg); if (tg.length < 4) throw new Error('Укажи Telegram');
      const u = DB.users[id] || {};
      to[k] = { tg, msg: S(v.msg, 300), nick: (dname(u) || S(v.nick, 24)).slice(0, 30), ts: Date.now() };
    }
    return { to, lastTg: TG(b.lastTg), ts: Date.now() };
  }
  if (col === 'tregs') {
    const regs = {}; let n = 0;
    for (const [k, v] of Object.entries((b && b.regs) || {})) {
      if (++n > 30) break; if (!ID(k) || !v) continue;
      const logo = typeof v.logo === 'string' && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(v.logo) && v.logo.length < 200000 ? v.logo : '';
      const team = S(v.team, 24), tg = TG(v.tg);
      if (!team || tg.length < 4 || !logo) throw new Error('Нужны название, Telegram и логотип');
      const t = DB.tours[k]; if (!t) throw new Error('Турнир не найден');
      if (!(((DB.tregs[id] || {}).regs || {})[k])) {
        if (tourClosed(k)) throw new Error('Регистрация закрыта');
        const cnt = Object.values(DB.tregs).filter(r => r.regs && r.regs[k]).length;
        if (t.slots && cnt >= t.slots) throw new Error('Мест нет');
      }
      regs[k] = { team, tg, logo };
    }
    return { regs, ts: Date.now() };
  }
  if (col === 'looks') {
    const HX = (v, n) => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : I(v, n);
    const HC = v => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : (+v >= 0 && +v < 11 && Number.isInteger(+v) ? +v : -1);
    const I = (v, n) => { const x = Math.round(+v); return Number.isInteger(x) && x >= 0 && x < n ? x : 0; };
    return {
      skin: HX(b.skin, 5), hairc: HX(b.hairc, 6), shirt: HX(b.shirt, 6),
      hc1: HC(b.hc1), hc2: HC(b.hc2),
      face: ONE(b.face, ['none', 'calm', 'smile', 'serious', 'glasses']) || 'none',
      hair: ONE(b.hair, ['none', 'mop', 'kyo', 'swept', 'donk', 'side']) || 'none',
      pat: ONE(b.pat, ['plain', 'stripes', 'sleeves', 'logo']) || 'plain',
      ts: Date.now(),
    };
  }
  if (col === 'tmsg') {
    const u = DB.users[id] || {};
    const msgs = (Array.isArray(b.msgs) ? b.msgs : []).slice(-100).map(m => ({ c: ID(m && m.c), t: S(m && m.t, 500), ts: Math.min(Date.now(), +((m && m.ts) || 0)) || Date.now() }))
      .filter(m => m.c && m.t && inTeam(id, m.c));
    return { n: (dname(u) || S(b.n, 24)).slice(0, 30), eid: u.eid || '', msgs, ts: Date.now() };
  }
  if (col === 'sqans') {
    const eid = (DB.users[id] || {}).eid || '';
    const a = {}; let n = 0;
    for (const [k, v] of Object.entries((b && b.a) || {})) {
      if (++n > 50) break; if (!ID(k) || k === id || !['yes', 'no'].includes(v)) continue;
      if (!squadHas(k, eid)) continue;
      a[k] = v;
    }
    return { eid, a, ts: Date.now() };
  }
  if (col === 'squads') {
    const name = S(b.name, 24);
    const logo = typeof b.logo === 'string' && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(b.logo) && b.logo.length < 200000 ? b.logo : '';
    if (!name) throw new Error('Напиши название команды');
    if (!logo) throw new Error('Загрузи логотип команды');
    const known = new Set(Object.values(DB.users).map(u => u && u.eid).filter(Boolean));
    const seen = new Set();
    const list = (a, n, label) => (Array.isArray(a) ? a.slice(0, n) : []).map((p, i) => {
      const t = `${label} ${i + 1}`;
      const eid = String((p && p.eid) || '').replace(/\D/g, '').padStart(6, '0').slice(-6);
      if (!/^\d{6}$/.test(eid)) throw new Error(`${t}: ID на ELOGRADE — 6 цифр`);
      if (!known.has(eid)) throw new Error(`${t}: ID ${eid} не найден, игрок должен хотя бы раз войти на ELOGRADE`);
      if (seen.has(eid)) throw new Error('ID игроков не должны повторяться');
      seen.add(eid);
      const pu = uidByEid(eid), u = DB.users[pu] || {};
      // ник, Steam и Telegram берутся из профиля игрока, а не вводятся вручную
      return { eid, nick: (dname(u) || 'Игрок').slice(0, 30), old: isOld(u), tg: u.tgu || '', steam: /^\d{17}$/.test(pu) ? `https://steamcommunity.com/profiles/${pu}/` : '' };
    });
    const players = list(b.players, 5, 'Игрок'), subs = list(b.subs, 2, 'Запасной'), coach = b.coach && b.coach.eid ? list([b.coach], 1, 'Тренер')[0] : null;
    if (!players.length) throw new Error('Заполни хотя бы капитана');
    const D = v => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : '');
    const matches = (Array.isArray(b.matches) ? b.matches : []).slice(0, 40).map(m => ({ id: S(m && m.id, 16) || Math.random().toString(36).slice(2, 10), d: D(m && m.d), tm: HM(m && m.tm), opp: S(m && m.opp, 30), note: S(m && m.note, 60) })).filter(m => m.d && m.opp);
    const HXC = v => (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : '');
    const kit = b.kit && HXC(b.kit.c) ? { c: HXC(b.kit.c), a: b.kit.a === 'none' ? 'none' : (HXC(b.kit.a) || '#ffffff'), p: ONE(b.kit.p, ['plain', 'sleeves', 'img']) || 'plain', img: typeof b.kit.img === 'string' && /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(b.kit.img) && b.kit.img.length < 160000 ? b.kit.img : '' } : null;
    return { name, tg: players[0].tg, logo, players, subs, coach, kit, matches, ts: Date.now() };
  }
  if (col === 'brackets') {
    if (!DB.tours[id]) throw new Error('Сначала создай турнир');
    const rounds = Array.isArray(b.rounds) ? b.rounds.slice(0, 32).map(r => (Array.isArray(r) ? r.slice(0, BRMAX) : []).map(m => ({
      a: ID(m && m.a), b: ID(m && m.b),
      sa: m && m.sa != null && m.sa !== '' && Number.isFinite(+m.sa) ? Math.max(0, Math.min(4, Math.round(+m.sa))) : null,
      sb: m && m.sb != null && m.sb !== '' && Number.isFinite(+m.sb) ? Math.max(0, Math.min(4, Math.round(+m.sb))) : null,
    }))) : [];
    const SC = v => (v != null && v !== '' && Number.isFinite(+v) ? Math.max(0, Math.min(4, Math.round(+v))) : null);
    const MT = m => ({ a: ID(m && m.a), b: ID(m && m.b), sa: SC(m && m.sa), sb: SC(m && m.sb) });
    const out = { sys: ONE(b.sys, SYSL) || 'se', rounds, ts: Date.now() };
    if (Array.isArray(b.po)) out.po = b.po.slice(0, 16).map(r => (Array.isArray(r) ? r.slice(0, BRMAX) : []).map(MT));
    if (Array.isArray(b.seeds)) out.seeds = b.seeds.slice(0, BRMAX * 2).map(ID);
    if (b.sc && typeof b.sc === 'object') { out.sc = {}; let n = 0; for (const [k, v] of Object.entries(b.sc)) { if (++n > BRMAX * 2) break; if (/^(w\d{1,2}_\d{1,5}|l\d{1,2}_\d{1,5}|gf)$/.test(k) && Array.isArray(v)) out.sc[k] = [SC(v[0]), SC(v[1])]; } }
    if (Array.isArray(b.groups)) { out.groups = b.groups.slice(0, BRMAX / 2).map(g => (Array.isArray(g) ? g.slice(0, 8).map(ID).filter(Boolean) : [])); out.gm = (Array.isArray(b.gm) ? b.gm : []).slice(0, BRMAX / 2).map(g => (Array.isArray(g) ? g.slice(0, 40).map(MT) : [])); }
    if (!Array.isArray(b.rounds) && (out.seeds || out.groups)) delete out.rounds;
    return out;
  }
}
for (const col of EXTRA) {
  app.post(`/api/${col}`, limit, express.json({ limit: col === 'brackets' ? '6mb' : '300kb' }), (req, res) => {
    const uid = who(req); if (!uid) return res.status(401).json({ error: NEED });
    if (!(DB.users[uid] || {}).nick) return res.status(400).json({ error: 'Сначала укажи ник' });
    try {
      const v = cleanExtra(col, req.body || {}, uid);
      if (col === 'squads') { const old = DB.squads[uid]; req._oldMatches = (old && old.matches) || []; v.sent = ((old && old.sent) || []).filter(e => squadEids(v).includes(e)); }
      put(col, uid, v); res.json({ ok: true });
      if (col === 'squads') inviteSquad(uid).catch(e => console.error('invite', e.message));
      if (col === 'squads') newMatches(uid, req._oldMatches || []).catch(e => console.error('match', e.message));
      if (col === 'sqans') tellCaptains(uid).catch(e => console.error('answer', e.message));
      if (col === 'tregs') for (const k of Object.keys(v.regs || {})) autoBracket(k);
    }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
  app.delete(`/api/${col}`, limit, (req, res) => {
    const uid = who(req); if (!uid) return res.status(401).json({ error: NEED });
    del(col, uid); res.json({ ok: true });
  });
}

/* ---- привязка Telegram: проверяем initData из мини-приложения ---- */
function tgUserFromInit(init) {
  if (!BOT_TOKEN || typeof init !== 'string' || init.length > 4096) return null;
  const p = new URLSearchParams(init); const hash = p.get('hash'); if (!hash) return null; p.delete('hash');
  const dcs = [...p.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => `${k}=${v}`).join('\n');
  const key = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const h = crypto.createHmac('sha256', key).update(dcs).digest('hex');
  if (h.length !== hash.length || !crypto.timingSafeEqual(Buffer.from(h), Buffer.from(hash))) return null;
  if (Date.now() / 1000 - (+p.get('auth_date') || 0) > 7 * 86400) return null;
  try { const u = JSON.parse(p.get('user') || 'null'); return u && Number.isInteger(u.id) ? u : null; } catch (e) { return null; }
}
/* капитан выходит из команды и передаёт капитанство игроку из состава */
app.post('/api/squads/transfer', limit, express.json({ limit: '5kb' }), (req, res) => {
  const uid = who(req); if (!uid) return res.status(401).json({ error: NEED });
  const sq = DB.squads[uid]; if (!sq) return res.status(400).json({ error: 'У тебя нет команды' });
  const eid = String((req.body && req.body.to) || ''); const to = uidByEid(eid);
  if (!to || to === uid || !squadHas(uid, eid) || answerOf(to, uid) !== 'yes') return res.status(400).json({ error: 'Капитаном можно сделать только игрока, который согласился быть в составе' });
  if (DB.squads[to]) return res.status(400).json({ error: 'У этого игрока уже есть своя команда' });
  const myEid = (DB.users[uid] || {}).eid;
  const all = [...(sq.players || []), ...(sq.subs || [])].filter(p => p && p.eid !== myEid);
  const cap = all.find(p => p.eid === eid);
  if (!cap) return res.status(400).json({ error: 'Капитаном может быть только игрок из состава' });
  const players = [cap, ...(sq.players || []).filter(p => p && p.eid !== eid && p.eid !== myEid)];
  const subs = (sq.subs || []).filter(p => p && p.eid !== eid && p.eid !== myEid);
  while (players.length < 5 && subs.length) players.push(subs.shift());
  put('squads', to, Object.assign({}, sq, { players, subs, tg: cap.tg || '', sent: (sq.sent || []).filter(e => e !== myEid), ts: Date.now() }));
  del('squads', uid);
  // ответы игроков, чат и записи на турниры переезжают к новому капитану
  for (const [k, r] of Object.entries(DB.sqans)) if (r && r.a && r.a[uid]) { const a = Object.assign({}, r.a); if (k !== to) a[to] = a[uid]; delete a[uid]; put('sqans', k, Object.assign({}, r, { a })); }
  for (const [k, r] of Object.entries(DB.tmsg)) if (r && (r.msgs || []).some(m => m.c === uid)) put('tmsg', k, Object.assign({}, r, { msgs: r.msgs.map(m => m.c === uid ? Object.assign({}, m, { c: to }) : m) }));
  if (DB.tregs[uid] && !DB.tregs[to]) { put('tregs', to, DB.tregs[uid]); del('tregs', uid); }
  res.json({ ok: true });
  const nt = (DB.users[to] || {}).tgid;
  if (nt && BOT_TOKEN) tgApi('sendMessage', { chat_id: nt, parse_mode: 'HTML', text: `Теперь ты капитан команды <b>${escH(sq.name)}</b>. ${escH((DB.users[uid] || {}).name || 'Прошлый капитан')} вышел из состава.`, reply_markup: { inline_keyboard: [[{ text: 'Открыть ELOGRADE', web_app: { url: BASE + '/' } }]] } }).catch(() => {});
});
/* поиск игроков по нику или ID: отдаём только ник, ID, аватар и медаль, без Telegram и Steam */
app.get('/api/find', limit, (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase().slice(0, 24);
  if (q.length < 2 && !/^\d+$/.test(q)) return res.json({ players: [] });
  const id = /^\d{1,6}$/.test(q) ? q.padStart(6, '0') : null;
  const out = [];
  for (const u of Object.values(DB.users)) {
    if (!u || !u.nick || !u.eid) continue;
    if ((id && u.eid === id) || (!/^\d+$/.test(q) && u.nick.toLowerCase().includes(q)) || (/^\d+$/.test(q) && u.eid.includes(q))) {
      out.push({ eid: u.eid, name: dname(u), old: isOld(u), avatar: bigAv(u.avatar) });
      if (out.length >= 20) break;
    }
  }
  out.sort((a, b) => (b.eid === id) - (a.eid === id) || a.eid.localeCompare(b.eid));
  res.json({ players: out });
});
app.get('/api/eid/:eid', limit, (req, res) => {
  if (!who(req)) return res.status(401).json({ error: NEED });
  const eid = String(req.params.eid || ''); if (!/^\d{6}$/.test(eid)) return res.status(400).json({ error: 'bad' });
  const uid = uidByEid(eid); if (!uid) return res.status(404).json({ error: 'Игрок с таким ID не найден' });
  const u = DB.users[uid];
  res.json({ eid, name: dname(u) || 'Игрок', old: isOld(u), avatar: bigAv(u.avatar), tg: u.tgu || '', steam: /^\d{17}$/.test(uid) ? `https://steamcommunity.com/profiles/${uid}/` : '' });
});
app.post('/api/me/tg', limit, express.json({ limit: '10kb' }), (req, res) => {
  const uid = who(req); if (!uid) return res.status(401).json({ error: NEED });
  const t = tgUserFromInit(req.body && req.body.init); if (!t) return res.status(400).json({ error: 'bad' });
  for (const [k, u] of Object.entries(DB.users)) if (k !== uid && u && u.tgid === t.id) put('users', k, Object.assign({}, u, { tgid: null }));
  const u = DB.users[uid] || {};
  const tgu = typeof t.username === 'string' ? t.username.replace(/[^A-Za-z0-9_]/g, '').slice(0, 32) : '';
  const keep = u.tguManual ? u.tgu : tgu;
  if (u.tgid !== t.id || u.tgu !== keep) put('users', uid, Object.assign({}, u, { tgid: t.id, tgu: keep }));
  res.json({ ok: true });
  inviteAllFor(uid).catch(e => console.error('invite', e.message));
});

/* ---- приглашения в команду: бот спрашивает каждого игрока ---- */
const escH = s => String(s || '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
async function askOne(cap, eid) {
  const sq = DB.squads[cap]; const pu = uidByEid(eid);
  if (!sq || !pu || pu === cap || answerOf(pu, cap) || !BOT_TOKEN) return false;
  const u = DB.users[pu]; if (!u || !u.tgid) return false;
  const capName = (DB.users[cap] || {}).name || (sq.players[0] || {}).nick || 'капитан';
  const r = await tgApi('sendMessage', {
    chat_id: u.tgid, parse_mode: 'HTML',
    text: sq.coach && sq.coach.eid === eid ? `Тебя зовут тренером в команду <b>${escH(sq.name)}</b>. Капитан: ${escH(capName)}.\n\nСогласен?` : `Тебя добавили в команду <b>${escH(sq.name)}</b>. Капитан: ${escH(capName)}.\n\nСогласен играть в этом составе?`,
    reply_markup: { inline_keyboard: [[{ text: '✅ Согласен', callback_data: `sq|y|${cap}` }, { text: '❌ Отказаться', callback_data: `sq|n|${cap}` }], [{ text: 'Открыть ELOGRADE', web_app: { url: BASE + '/' } }]] },
  });
  return !!(r && r.ok);
}
async function inviteSquad(cap) {
  const sq = DB.squads[cap]; if (!sq) return;
  const sent = new Set(sq.sent || []); let changed = false;
  for (const eid of squadEids(sq)) if (!sent.has(eid) && await askOne(cap, eid)) { sent.add(eid); changed = true; }
  if (changed && DB.squads[cap]) put('squads', cap, Object.assign({}, DB.squads[cap], { sent: [...sent] }));
}
async function inviteAllFor(uid) {
  const eid = (DB.users[uid] || {}).eid; if (!eid) return;
  for (const cap of Object.keys(DB.squads)) if (squadHas(cap, eid) && !(DB.squads[cap].sent || []).includes(eid)) await inviteSquad(cap);
}
async function newMatches(cap, old) {
  const sq = DB.squads[cap]; if (!sq || !BOT_TOKEN) return;
  const was = new Set(old.map(m => m.id));
  const add = (sq.matches || []).filter(m => !was.has(m.id)); if (!add.length) return;
  const who = [cap, ...squadEids(sq).map(uidByEid).filter(u => u && u !== cap && answerOf(u, cap) === 'yes')];
  const txt = add.map(m => `📅 ${m.d.split('-').reverse().join('.')}${m.tm ? ' в ' + m.tm : ''} — против <b>${escH(m.opp)}</b>${m.note ? ' (' + escH(m.note) + ')' : ''}`).join('\n');
  for (const u of new Set(who)) { const t = (DB.users[u] || {}).tgid; if (t) await tgApi('sendMessage', { chat_id: t, parse_mode: 'HTML', text: `Новый матч команды <b>${escH(sq.name)}</b>:\n${txt}`, reply_markup: { inline_keyboard: [[{ text: 'Открыть ELOGRADE', web_app: { url: BASE + '/' } }]] } }); }
}
const told = {};
async function tellCaptains(uid) {
  const u = DB.users[uid] || {}, a = (DB.sqans[uid] || {}).a || {};
  for (const [cap, v] of Object.entries(a)) {
    const key = `${uid}|${cap}`; if (told[key] === v) continue; told[key] = v;
    const c = DB.users[cap]; const sq = DB.squads[cap];
    if (!c || !c.tgid || !sq || !BOT_TOKEN) continue;
    await tgApi('sendMessage', { chat_id: c.tgid, parse_mode: 'HTML', text: `${escH(dname(u) || 'Игрок')} (ID ${u.eid}) ${v === 'yes' ? '✅ согласился играть' : '❌ отказался от места'} в команде <b>${escH(sq.name)}</b>.` });
  }
}
async function onCallback(q) {
  if (q.data === 'sub|chk') {
    const ok = await isSub(q.from && q.from.id, true);
    await tgApi('answerCallbackQuery', { callback_query_id: q.id, text: ok ? 'Спасибо за подписку!' : 'Подписка не найдена. Подпишись и нажми ещё раз', show_alert: !ok });
    if (ok && q.message) { await tgApi('deleteMessage', { chat_id: q.message.chat.id, message_id: q.message.message_id }).catch(() => {}); tgApi('sendMessage', appMsg(q.message.chat.id)); }
    return;
  }
  if (/^tr\|/.test(q.data || '')) return onResult(q);
  const m = /^sq\|([yn])\|(\d{1,40}|[A-Za-z0-9_:-]{1,40})$/.exec(q.data || '');
  const done = text => tgApi('answerCallbackQuery', { callback_query_id: q.id, text });
  if (!m) return done('');
  const v = m[1] === 'y' ? 'yes' : 'no', cap = m[2];
  const uid = Object.keys(DB.users).find(k => DB.users[k] && DB.users[k].tgid === (q.from && q.from.id));
  if (!uid) return done('Открой ELOGRADE и войди через Steam');
  const eid = DB.users[uid].eid, sq = DB.squads[cap];
  if (!sq || !squadHas(cap, eid)) { await done('Тебя уже нет в этом составе'); return; }
  const cur = DB.sqans[uid] || { eid, a: {} };
  put('sqans', uid, { eid, a: Object.assign({}, cur.a, { [cap]: v }), ts: Date.now() });
  await done(v === 'yes' ? 'Ты в составе' : 'Отказ отправлен');
  if (q.message) await tgApi('editMessageText', { chat_id: q.message.chat.id, message_id: q.message.message_id, parse_mode: 'HTML',
    text: `Команда <b>${escH(sq.name)}</b>: ${v === 'yes' ? '✅ ты согласился играть в составе.' : '❌ ты отказался от места в составе.'}\nПередумаешь — ответ можно поменять в ELOGRADE.` });
  tellCaptains(uid).catch(() => {});
}

/* ---- результаты матчей: капитан отправляет счёт и ссылку, организатор подтверждает в боте ---- */
const teamOf = (tid, uid) => (((DB.tregs[uid] || {}).regs || {})[tid]) || null;
function locMatch(b, loc) {
  if (!b || !loc) return null;
  if (loc.k === 'r') return ((b.rounds || [])[loc.ri] || [])[loc.mi] || null;
  if (loc.k === 'g') return ((b.gm || [])[loc.gi] || [])[loc.mi] || null;
  if (loc.k === 'p') return ((b.po || [])[loc.ri] || [])[loc.mi] || null;
  return null;
}
const stageName = (b, loc) => loc.k === 'p' ? 'Плей-офф' : loc.k === 'd' ? (loc.id === 'gf' ? 'Гранд-финал' : loc.id[0] === 'w' ? 'Верхняя сетка' : 'Нижняя сетка') : loc.k === 'g' ? 'Группа ' + 'ABCDEFGHIJKLMNOP'[loc.gi] : (b.sys === 'sw' ? 'Швейцарка, раунд ' : b.sys === 'rr' ? 'Тур ' : 'Раунд ') + (loc.ri + 1);
app.post('/api/tres', limit, express.json({ limit: '4kb' }), async (req, res) => {
  const uid = who(req); if (!uid) return res.status(401).json({ error: NEED });
  try {
    const q = req.body || {}, tid = ID(q.tid), t = DB.tours[tid], b = DB.brackets[tid];
    if (!t || !b) throw new Error('Турнир или сетка не найдены');
    if (!teamOf(tid, uid)) throw new Error('Твоя команда не записана на этот турнир');
    const my = N(q.my, 0, 4), their = N(q.their, 0, 4);
    if (my === '' || their === '') throw new Error('Укажи счёт обеих команд');
    if (my === their) throw new Error('Ничьей быть не может');
    const BOS = { BO1: 1, BO3: 2, BO5: 3, BO7: 4 }; if (!Object.values(BOS).includes(Math.max(my, their))) throw new Error('Впиши счёт серии, например 2 : 1');
    const link = S(q.link, 300); if (!/^https:\/\/\S+$/.test(link)) throw new Error('Вставь ссылку на матч, она начинается с https://');
    const l = q.loc || {}, k = ONE(l.k, ['r', 'g', 'd', 'p']); if (!k) throw new Error('Матч не найден');
    const loc = { k, ri: N(l.ri, 0, 64), mi: N(l.mi, 0, 100000), gi: N(l.gi, 0, 10000), id: S(l.id, 16) };
    let side, opp;
    if (k === 'd') {
      if (!/^(w\d{1,2}_\d{1,5}|l\d{1,2}_\d{1,5}|gf)$/.test(loc.id)) throw new Error('Матч не найден');
      side = ONE(l.side, ['a', 'b']); opp = ID(q.opp);
      if (!side || !opp || !teamOf(tid, opp)) throw new Error('Матч не найден');
    } else {
      const m = locMatch(b, loc); if (!m || !m.a || !m.b || (m.a !== uid && m.b !== uid)) throw new Error('Матч не найден, обнови страницу');
      side = m.a === uid ? 'a' : 'b'; opp = side === 'a' ? m.b : m.a;
    }
    const org = (DB.users[tid] || {}).tgid;
    if (!org || !BOT_TOKEN) throw new Error(`Организатор ещё не открывал бота. Напиши ему сам${t.tg ? ': @' + t.tg : ''}`);
    if (Object.values(DB.tres).filter(r => r && r.from === uid && r.tid === tid && r.st === 'wait').length >= 3) throw new Error('Уже ждут подтверждения 3 результата, дождись ответа организатора');
    const rid = crypto.randomBytes(6).toString('hex');
    const me = teamOf(tid, uid), op = teamOf(tid, opp);
    put('tres', rid, { tid, from: uid, opp, loc, side, my, their, link, st: 'wait', ts: Date.now() });
    await tgApi('sendMessage', { chat_id: org, parse_mode: 'HTML', disable_web_page_preview: true,
      text: `🏆 <b>${escH(t.name)}</b> · ${escH(stageName(b, loc))}\n\n<b>${escH(me.team)}</b> ${my} : ${their} <b>${escH(op.team)}</b>\n\nОтправил капитан${me.tg ? ' @' + escH(me.tg) : ''} (${escH(me.team)}).\nСсылка на игру: ${escH(link)}\n\nПроверь счёт по ссылке и подтверди.`,
      reply_markup: { inline_keyboard: [[{ text: '🔗 Открыть игру', url: link }], [{ text: '✅ Засчитать', callback_data: 'tr|y|' + rid }, { text: '❌ Отклонить', callback_data: 'tr|n|' + rid }]] } });
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
async function onResult(q) {
  const done = text => tgApi('answerCallbackQuery', { callback_query_id: q.id, text });
  const m = /^tr\|([yn])\|([0-9a-f]{12})$/.exec(q.data || ''); if (!m) return done('');
  const r = DB.tres[m[2]]; if (!r) return done('Результат не найден');
  const t = DB.tours[r.tid]; if (!t || (DB.users[r.tid] || {}).tgid !== (q.from && q.from.id)) return done('Подтверждать может только организатор');
  if (r.st !== 'wait') return done('Уже обработано');
  const me = teamOf(r.tid, r.from) || { team: 'Команда' }, op = teamOf(r.tid, r.opp) || { team: 'Соперник' };
  const line = `<b>${escH(me.team)}</b> ${r.my} : ${r.their} <b>${escH(op.team)}</b>`;
  const tell = (uid, text) => { const c = (DB.users[uid] || {}).tgid; if (c) tgApi('sendMessage', { chat_id: c, parse_mode: 'HTML', text, reply_markup: { inline_keyboard: [[{ text: 'Открыть ELOGRADE', web_app: { url: BASE + '/' } }]] } }).catch(() => {}); };
  if (m[1] === 'n') {
    put('tres', m[2], Object.assign({}, r, { st: 'no' }));
    tell(r.from, `❌ Организатор турнира <b>${escH(t.name)}</b> не засчитал результат ${line}. Свяжись с ним${t.tg ? ': @' + escH(t.tg) : ''}.`);
    await done('Отклонено');
  } else {
    const b = JSON.parse(JSON.stringify(DB.brackets[r.tid] || null)); if (!b) return done('Сетки уже нет');
    const sa = r.side === 'a' ? r.my : r.their, sb = r.side === 'a' ? r.their : r.my;
    if (r.loc.k === 'd') { b.sc = b.sc || {}; b.sc[r.loc.id] = [sa, sb]; }
    else {
      const mt = locMatch(b, r.loc); if (!mt || ![mt.a, mt.b].includes(r.from) || ![mt.a, mt.b].includes(r.opp)) return done('Сетка изменилась, внеси счёт в приложении');
      mt.sa = sa; mt.sb = sb;
      if (r.loc.k === 'r' && (b.sys === 'se' || b.sys === 'gp')) b.rounds = propagate(b.rounds);
      if (r.loc.k === 'p') b.po = propagate(b.po);
    }
    b.ts = Date.now(); put('brackets', r.tid, b); put('tres', m[2], Object.assign({}, r, { st: 'ok' }));
    for (const u of [r.from, r.opp]) tell(u, `✅ Организатор турнира <b>${escH(t.name)}</b> засчитал результат: ${line}.`);
    await done('Засчитано, сетка обновлена');
  }
  if (q.message) tgApi('editMessageReplyMarkup', { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: [[{ text: m[1] === 'y' ? '✅ Засчитано' : '❌ Отклонено', callback_data: 'tr|x' }]] } }).catch(() => {});
}

/* ---- бот: ответ на /start кнопкой приложения ---- */
const HOOK_PATH = '/tg/hook/' + sign('hook').slice(0, 24);
const HOOK_SECRET = sign('hook-secret').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
// ---- турниры: авто-сетка ----
const tourRegIds = tid => Object.entries(DB.tregs).filter(([, r]) => r && r.regs && r.regs[tid]).map(([id]) => id);
const tourDeadline = t => (t && t.auto && t.regd ? Date.parse(`${t.regd}T${t.regt || '23:59'}:00+03:00`) : null);
function tourClosed(tid) {
  if (hasBr(tid)) return true;
  const t = DB.tours[tid]; const d = tourDeadline(t); return !!(d && Date.now() >= d);
}
function hasBr(tid) { const b = DB.brackets[tid]; return !!(b && ((Array.isArray(b.rounds) && b.rounds.length) || Array.isArray(b.seeds) || Array.isArray(b.groups))); }
function shuffleA(a) { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
function winnerOf(m) { if (m.a && !m.b && m._done) return m.a; if (m.b && !m.a && m._done) return m.b; if (m.a && m.b && m.sa != null && m.sb != null && m.sa !== m.sb) return m.sa > m.sb ? m.a : m.b; return null; }
function propagate(rounds) {
  rounds = rounds.map(r => r.map(m => ({ a: m.a || null, b: m.b || null, sa: m.sa ?? null, sb: m.sb ?? null })));
  for (let r = 0; r < rounds.length; r++) rounds[r].forEach((m, i) => {
    m._done = r === 0 || (rounds[r - 1][2 * i]._fin && rounds[r - 1][2 * i + 1]._fin);
    const w = winnerOf(m); m._fin = !!w || (!m.a && !m.b && m._done);
    if (r + 1 < rounds.length) { const nx = rounds[r + 1][i >> 1]; const side = i % 2 ? 'b' : 'a'; const prev = nx[side]; nx[side] = w; if (prev !== w) { nx.sa = null; nx.sb = null; } }
  });
  return rounds.map(r => r.map(({ a, b, sa, sb }) => ({ a, b, sa, sb })));
}
function genSE(ids) {
  let n = 2; while (n < ids.length) n *= 2; const sh = shuffleA(ids);
  const byes = n - sh.length, half = n / 2, bySet = new Set(Array.from({ length: byes }, (_, j) => Math.floor(j * half / byes)));
  const r1 = []; let k = 0; for (let i = 0; i < half; i++) { const a = sh[k++] || null; const b = bySet.has(i) ? null : (sh[k++] || null); r1.push({ a, b, sa: null, sb: null }); }
  const rounds = [r1]; let m = n / 4; while (m >= 1) { rounds.push(Array.from({ length: m }, () => ({ a: null, b: null, sa: null, sb: null }))); m /= 2; }
  return propagate(rounds);
}
function genRR(ids) {
  const t = shuffleA(ids); if (t.length % 2) t.push(null); const n = t.length, rounds = [];
  for (let r = 0; r < n - 1; r++) {
    const rd = []; for (let i = 0; i < n / 2; i++) { const a = t[i], b = t[n - 1 - i]; if (a && b) rd.push({ a, b, sa: null, sb: null }); }
    rounds.push(rd); t.splice(1, 0, t.pop());
  }
  return rounds;
}
function swFirst(ids) { const t = shuffleA(ids), rd = []; while (t.length) { const a = t.shift(), b = t.shift() || null; rd.push({ a, b, sa: null, sb: null }); } return rd; }
function gpGen(ids) {
  const sh = shuffleA(ids), g = Math.max(2, Math.round(sh.length / 4)), G = Array.from({ length: g }, () => []);
  sh.forEach((id, i) => { const r = Math.floor(i / g), c = r % 2 ? g - 1 - i % g : i % g; G[c].push(id); });
  return { groups: G, gm: G.map(x => genRR(x).flat()) };
}
function genDoc(sys, ids) {
  if (sys === 'de' && ids.length >= 3) return { sys, seeds: genSE(ids)[0].flatMap(m => [m.a, m.b]), sc: {} };
  if (sys === 'sw') return { sys, rounds: [swFirst(ids)] };
  if (sys === 'gp' && ids.length >= 4) return Object.assign({ sys }, gpGen(ids));
  if (sys === 'rr' || sys === 'gp') return { sys: 'rr', rounds: genRR(ids) };
  return { sys: 'se', rounds: genSE(ids) };
}
function autoBracket(tid) {
  const t = DB.tours[tid]; if (!t || !t.auto) return;
  if (hasBr(tid)) return;
  const ids = tourRegIds(tid), d = tourDeadline(t);
  if (!((d && Date.now() >= d) || (t.slots && ids.length >= t.slots))) return;
  if (ids.length < Math.max(2, +t.minT || 2) || ids.length > BRMAX) return;
  put('brackets', tid, Object.assign(genDoc(SYSL.includes(t.sys) ? t.sys : 'se', ids), { auto: true, ts: Date.now() }));
  if (BOT_TOKEN) for (const id of ids) {
    const chat = (DB.users[id] || {}).tgid; if (!chat) continue;
    tgApi('sendMessage', { chat_id: chat, parse_mode: 'HTML', text: `Регистрация на турнир <b>${escH(t.name)}</b> закрыта, сетка готова. Команд: ${ids.length}.`, reply_markup: { inline_keyboard: [[{ text: 'Открыть ELOGRADE', web_app: { url: BASE + '/' } }]] } }).catch(() => {});
  }
}
setInterval(() => { for (const tid of Object.keys(DB.tours)) { try { autoBracket(tid); } catch (e) { console.error('auto bracket', e.message); } } }, 60e3).unref();

/* первый официальный турнир ELOGRADE: создаётся один раз от имени админа */
function seedFirstTour() {
  const a = ADMIN && DB.users[ADMIN]; if (!a || a.seedE1) return;
  if (!DB.tours[ADMIN]) {
    const d = new Date(Date.now() + 3 * 3600e3 + 14 * 864e5).toISOString().slice(0, 10);
    put('tours', ADMIN, { tg: a.tgu || 'elocsgo', name: "Elograde 1'st", desc: 'Первый турнир ELOGRADE. Швейцарка как на мейджоре, потом плей-офф.', date: d, time: '12:00',
      fmt: '5×5', sys: 'sw', bos: { m: 'BO1', dec: 'BO3', po: 'BO3', f: 'BO5' }, bo: 'BO1', slots: BRMAX, minT: 16, prize: '', auto: true, regd: d, regt: '12:00', srv: 'fastcup', plink: '', ts: Date.now() });
    console.log("Создан турнир Elograde 1'st на", d);
    put('users', ADMIN, Object.assign({}, DB.users[ADMIN], { seedE1: true }));
  } else console.log("  ! у админа уже есть свой турнир — Elograde 1'st не создан, удали старый и перезапусти сервер");
}
async function tgApi(method, body) {
  const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({})); if (!j.ok) console.error('telegram', method, j.description || r.status);
  return j;
}
app.post(HOOK_PATH, express.json({ limit: '100kb' }), (req, res) => {
  if (req.get('x-telegram-bot-api-secret-token') !== HOOK_SECRET) return res.sendStatus(403);
  res.sendStatus(200);
  if (req.body && req.body.callback_query) { onCallback(req.body.callback_query).catch(e => console.error('callback', e.message)); return; }
  const m = req.body && req.body.message;
  const adm = m && m.from && ADMIN && (DB.users[ADMIN] || {}).tgid === m.from.id;
  const dm = adm && /^\/delsquad\s+(\d{6})$/.exec((m.text || '').trim());
  if (dm) {
    const uid = uidByEid(dm[1]);
    const ok = uid && DB.squads[uid];
    if (ok) del('squads', uid);
    tgApi('sendMessage', { chat_id: m.chat.id, text: ok ? `Команда игрока ${dm[1]} удалена` : `У игрока ${dm[1]} нет своей команды` }).catch(() => {});
    return;
  }
  if (m && m.chat && m.chat.type === 'private' && /^\/subcheck\b/.test(m.text || '')) {
    (async () => {
      const j = await tgApi('getChatMember', { chat_id: SUB_CHAT, user_id: m.from.id });
      tgApi('sendMessage', { chat_id: m.chat.id, text: j.ok ? `Канал ${SUB_CHAT}: бот может проверять подписку ✅\nТвой статус: ${j.result.status}` : `Канал ${SUB_CHAT}: проверка не работает ❌\n${j.description || ''}\n\nДобавь бота администратором в канал.` });
    })().catch(() => {});
    return;
  }
  if (m && m.chat && m.chat.type === 'private' && /^\/start\b/.test(m.text || '')) {
    (async () => {
      if (m.from && !(await isSub(m.from.id, true))) return tgApi('sendMessage', subAsk(m.chat.id));
      tgApi('sendMessage', appMsg(m.chat.id));
    })().catch(e => console.error('start', e.message));
  }
});
const appMsg = chat_id => ({ chat_id, text: 'ELOGRADE — тиммейты, команды, праки и турниры по CS2.', reply_markup: { inline_keyboard: [[{ text: 'Открыть ELOGRADE', web_app: { url: BASE + '/' } }]] } });
const subAsk = chat_id => ({ chat_id, text: 'Чтобы пользоваться ELOGRADE, подпишись на наш канал ' + SUB_CHAT + ' — там новости, турниры и розыгрыши.', reply_markup: { inline_keyboard: [[{ text: '📢 Подписаться', url: SUB_URL }], [{ text: '✅ Я подписался', callback_data: 'sub|chk' }]] } });
async function setupBot() {
  if (!BOT_TOKEN || !BASE.startsWith('https://')) return;
  await tgApi('setWebhook', { url: BASE + HOOK_PATH, secret_token: HOOK_SECRET, allowed_updates: ['message', 'callback_query'], drop_pending_updates: true });
  await tgApi('setChatMenuButton', { menu_button: { type: 'web_app', text: 'ELOGRADE', web_app: { url: BASE + '/' } } });
  console.log('Бот настроен: /start и кнопка меню открывают', BASE);
}

app.get('/healthz', (req, res) => res.send('ok'));
app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html' }));

loadDB().then(() => {
  for (const [id, u] of Object.entries(DB.users).sort((a, b) => (a[1].statsAt || 0) - (b[1].statsAt || 0))) {
    if (id === ADMIN && u.eid !== '000001') put('users', id, Object.assign({}, u, { eid: '000001' }));
  }
  // 000001 закреплён за админом: если он был у кого-то другого, выдаём ему новый номер
  for (const [id, u] of Object.entries(DB.users).sort((a, b) => (a[1].statsAt || 0) - (b[1].statsAt || 0))) {
    if (id !== ADMIN && (!u.eid || u.eid === '000000' || (ADMIN && u.eid === '000001'))) put('users', id, Object.assign({}, u, { eid: nextEid() }));
  }
  seedFirstTour();
  app.listen(PORT, () => {
    console.log(`ELOGRADE запущен: ${BASE}`);
    if (!STEAM_KEY) console.log('  ! нет STEAM_API_KEY — ник и аватар из Steam не подтянутся');
    if (!FACEIT_KEY) console.log('  ! нет FACEIT_API_KEY — статистика FACEIT не подтянется');
    setupBot().catch(e => console.error('бот', e.message));
    // Бесплатный Render засыпает через 15 минут без входящих запросов.
    // Пока сервер работает, он сам заходит на свой публичный адрес раз в 10 минут.
    const PUB = process.env.RENDER_EXTERNAL_URL || (process.env.KEEP_AWAKE && process.env.BASE_URL);
    if (PUB) {
      const ping = () => fetch(PUB.replace(/\/$/, '') + '/healthz', { headers: { 'User-Agent': 'elograde-keepalive' } }).catch(() => {});
      setInterval(ping, 10 * 60 * 1000).unref();
      console.log('  keep-alive: пингую', PUB, 'каждые 10 минут');
    }
  });
}).catch(e => { console.error('Не удалось открыть базу:', e.message); process.exit(1); });
