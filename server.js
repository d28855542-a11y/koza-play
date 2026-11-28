'use strict';
/* KOZA PLAY — сервер без зовнішніх залежностей (тільки вбудований Node.js 18+). */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Readable, pipeline } = require('stream');

const sha256hex = (d) => crypto.createHash('sha256').update(d).digest('hex');
const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rnd = (n) => crypto.randomBytes(n).toString('hex');
const uriEnc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const bad = (m, status = 400) => Object.assign(new Error(m), { status });
async function toBuf(stream) { const c = []; for await (const x of stream) c.push(x); return Buffer.concat(c); }

/* ================= AWS Signature V4 (для Cloudflare R2 та інших S3-сховищ) ================= */
function signV4({ method, path: p, query = '', headers, payloadHash, region, service = 's3', accessKeyId, secretAccessKey, date }) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()]));
  const names = Object.keys(lower).sort();
  const canon = [method, p, query, names.map((n) => `${n}:${lower[n]}\n`).join(''), names.join(';'), payloadHash].join('\n');
  const day = date.slice(0, 8), scope = `${day}/${region}/${service}/aws4_request`;
  const sts = ['AWS4-HMAC-SHA256', date, scope, sha256hex(canon)].join('\n');
  const key = hmac(hmac(hmac(hmac('AWS4' + secretAccessKey, day), region), service), 'aws4_request');
  const sig = crypto.createHmac('sha256', key).update(sts).digest('hex');
  return `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${sig}`;
}
module.exports = { signV4 };

/* ================= Сховища: get -> {stream,length} | null, put, del ================= */
function s3Store({ endpoint, region, bucket, accessKeyId, secretAccessKey }) {
  const base = new URL(endpoint);
  async function call(method, key, body, type) {
    const payload = body || Buffer.alloc(0);
    const hash = sha256hex(payload);
    const urlPath = base.pathname.replace(/\/+$/, '') + '/' + uriEnc(bucket) + '/' + key.split('/').map(uriEnc).join('/');
    const date = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
    const signed = { host: base.host, 'x-amz-content-sha256': hash, 'x-amz-date': date };
    const auth = signV4({ method, path: urlPath, headers: signed, payloadHash: hash, region, accessKeyId, secretAccessKey, date });
    const headers = { 'x-amz-content-sha256': hash, 'x-amz-date': date, Authorization: auth };
    if (body) headers['Content-Type'] = type || 'application/octet-stream';
    const r = await fetch(base.origin + urlPath, { method, headers, body: body || undefined });
    if (r.status === 404 && method !== 'PUT') { await r.arrayBuffer(); return null; }
    if (!r.ok) { const t = await r.text().catch(() => ''); throw new Error(`S3 ${method} ${key} -> ${r.status} ${t.slice(0, 300)}`); }
    return r;
  }
  return {
    kind: 's3', persistent: true,
    async get(key) {
      const r = await call('GET', key);
      if (!r) return null;
      return { stream: Readable.fromWeb(r.body), length: Number(r.headers.get('content-length')) || undefined };
    },
    async put(key, buf, type) { await call('PUT', key, buf, type); },
    async del(key) { try { const r = await call('DELETE', key); if (r) await r.arrayBuffer(); } catch (e) { console.error('del', e.message); } },
  };
}
function localStore(dir, persistent) {
  const root = path.resolve(dir);
  const abs = (k) => { const f = path.resolve(root, k); if (!f.startsWith(root + path.sep)) throw new Error('bad key'); return f; };
  return {
    kind: 'local', persistent,
    async get(key) {
      const f = abs(key);
      let st; try { st = await fs.promises.stat(f); } catch { return null; }
      return { stream: fs.createReadStream(f), length: st.size };
    },
    async put(key, buf) {
      const f = abs(key);
      await fs.promises.mkdir(path.dirname(f), { recursive: true });
      const t = f + '.tmp' + rnd(3);
      await fs.promises.writeFile(t, buf);
      await fs.promises.rename(t, f);
    },
    async del(key) { await fs.promises.unlink(abs(key)).catch(() => {}); },
  };
}

/* ================= Налаштування ================= */
const E = process.env;
const RESERVED = /^\/(api|media|download|healthz|style\.css|app\.js|admin\.js|sw\.js|manifest\.webmanifest|icon-)/;
let ADMIN_PATH = (E.ADMIN_PATH || '/admin').trim();
if (!ADMIN_PATH.startsWith('/')) ADMIN_PATH = '/' + ADMIN_PATH;
ADMIN_PATH = ADMIN_PATH.replace(/\/+$/, '');
if (!/^\/[A-Za-z0-9._~-]+$/.test(ADMIN_PATH) || RESERVED.test(ADMIN_PATH)) { console.warn('ADMIN_PATH некоректний, використано /admin'); ADMIN_PATH = '/admin'; }
const SECRET = E.SESSION_SECRET || rnd(32);
const MAX_APK = 40 * 1024 * 1024, MAX_IMG = 5 * 1024 * 1024, MAX_SCREENS = 8;
const MAX_BODY = MAX_APK + MAX_IMG * (MAX_SCREENS + 1) + 1024 * 1024;
const s3ok = E.S3_ENDPOINT && E.S3_BUCKET && E.S3_ACCESS_KEY_ID && E.S3_SECRET_ACCESS_KEY;
const store = s3ok
  ? s3Store({ endpoint: E.S3_ENDPOINT, region: E.S3_REGION || 'auto', bucket: E.S3_BUCKET, accessKeyId: E.S3_ACCESS_KEY_ID, secretAccessKey: E.S3_SECRET_ACCESS_KEY })
  : localStore(E.DATA_DIR || path.join(__dirname, 'data'), !!E.DATA_DIR);

/* ================= Список ігор (JSON у сховищі; APK і картинки — окремі файли) ================= */
const DB_KEY = 'data/games.json';
let db = null, loading = null, chain = Promise.resolve(), saveTimer = null;
function load() {
  if (db) return Promise.resolve(db);
  if (!loading) loading = (async () => {
    try {
      const o = await store.get(DB_KEY);
      db = o ? JSON.parse((await toBuf(o.stream)).toString('utf8')) : { games: [] };
      if (!Array.isArray(db.games)) db = { games: [] };
      return db;
    } catch (e) {
      loading = null; console.error('Не вдалося прочитати список ігор:', e.message);
      throw bad('Сховище недоступне або налаштоване неправильно. Перевірте змінні S3_* у Render.', 503);
    }
  })();
  return loading;
}
const save = () => store.put(DB_KEY, Buffer.from(JSON.stringify(db)), 'application/json');
const locked = (fn) => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };
const saveLater = () => { if (!saveTimer) saveTimer = setTimeout(() => { saveTimer = null; locked(save).catch((e) => console.error(e.message)); }, 20000); };
const pub = (g) => ({
  id: g.id, title: g.title, short: g.short, full: g.full, version: g.version, size: g.size, featured: !!g.featured,
  downloads: g.downloads || 0, createdAt: g.createdAt, updatedAt: g.updatedAt,
  icon: '/media/' + g.icon, screenshots: (g.screens || []).map((k) => '/media/' + k),
});

/* ================= Авторизація (тільки на сервері) ================= */
const sign = (p) => crypto.createHmac('sha256', SECRET).update(p).digest('base64url');
const makeToken = () => { const p = Buffer.from(JSON.stringify({ exp: Date.now() + 7 * 864e5 })).toString('base64url'); return p + '.' + sign(p); };
function validToken(t) {
  if (!t) return false;
  const [p, s] = t.split('.');
  if (!p || !s) return false;
  const e = sign(p);
  if (s.length !== e.length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(e))) return false;
  try { return JSON.parse(Buffer.from(p, 'base64url').toString()).exp > Date.now(); } catch { return false; }
}
const cookies = (req) => Object.fromEntries((req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((a) => a[0]).map(([k, ...v]) => [k, v.join('=')]));
const isAdmin = (req) => validToken(cookies(req).kp_s);
function needAdmin(req) {
  if (!isAdmin(req)) throw bad('Потрібен вхід', 401);
  const o = req.headers.origin;
  if (o) { let h; try { h = new URL(o).host; } catch {} if (h !== req.headers.host) throw bad('Заборонено', 403); }
}
const secure = (req) => !!req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https';
const fails = new Map(); let failQueue = Promise.resolve(), failWaiting = 0;
const clientIp = (req) => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

/* ================= Допоміжне ================= */
function send(res, status, body, headers = {}) { res.writeHead(status, headers); res.end(body); }
const json = (res, status, obj) => send(res, status, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });

async function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let n = 0, over = false; const c = [];
    req.on('data', (d) => { n += d.length; if (over) { if (n > limit * 4) req.destroy(); return; } if (n > limit) { over = true; c.length = 0; } else c.push(d); });
    req.on('end', () => (over ? reject(bad('Запит завеликий (APK до 40 МБ, кожна картинка до 5 МБ)', 413)) : resolve(Buffer.concat(c))));
    req.on('error', reject);
  });
}
function parseMultipart(buf, ct) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ct || '');
  if (!m) throw bad('Некоректна форма');
  const b = Buffer.from('--' + (m[1] || m[2]).trim());
  const fields = {}, files = {};
  let pos = buf.indexOf(b);
  while (pos !== -1) {
    let start = pos + b.length;
    if (buf[start] === 45 && buf[start + 1] === 45) break;
    start += 2;
    const next = buf.indexOf(b, start);
    if (next === -1) break;
    const part = buf.subarray(start, next - 2);
    const he = part.indexOf('\r\n\r\n');
    if (he !== -1) {
      const head = part.subarray(0, he).toString('utf8'), data = part.subarray(he + 4);
      const name = /name="([^"]*)"/i.exec(head), fn = /filename="([^"]*)"/i.exec(head);
      if (name) {
        if (fn) { if (fn[1] && data.length) (files[name[1]] = files[name[1]] || []).push({ filename: fn[1], data }); }
        else fields[name[1]] = data.toString('utf8');
      }
    }
    pos = next;
  }
  return { fields, files };
}
async function readForm(req) {
  if (!/^multipart\/form-data/i.test(req.headers['content-type'] || '')) throw bad('Некоректна форма');
  return parseMultipart(await readBody(req, MAX_BODY), req.headers['content-type']);
}
const imgExt = (b) => {
  if (b.length < 12) return null;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP') return 'webp';
  return null;
};
const IMG_MIME = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };
function checkImg(f) {
  if (f.data.length > MAX_IMG) throw bad('Кожна картинка має бути до 5 МБ');
  const e = imgExt(f.data);
  if (!e) throw bad('Картинки мають бути у форматі PNG, JPG або WEBP');
  return e;
}
function checkApk(f) {
  if (!/\.apk$/i.test(f.filename) || f.data.subarray(0, 4).toString('hex') !== '504b0304') throw bad('Це не схоже на APK-файл');
  if (f.data.length > MAX_APK) throw bad('APK більший за 40 МБ');
}
const txt = (f, k, max) => String(f[k] ?? '').trim().slice(0, max);
const yes = (v) => /^(on|1|true)$/.test(String(v));

/* ================= Дії ================= */
async function createGame(req, res) {
  const { fields: f, files } = await readForm(req);
  const title = txt(f, 'title', 80), short = txt(f, 'short', 160), version = txt(f, 'version', 20);
  if (!title || !short || !version) throw bad('Заповніть назву, короткий опис і версію');
  if (!files.icon) throw bad('Додайте іконку');
  if (!files.apk) throw bad('Додайте APK-файл');
  checkApk(files.apk[0]);
  const iconExt = checkImg(files.icon[0]);
  const shots = (files.screens || []).slice(0, MAX_SCREENS);
  const shotExt = shots.map(checkImg);
  const id = rnd(6), now = Date.now(), written = [];
  const put = async (key, buf, type) => { await store.put(key, buf, type); written.push(key); };
  const g = { id, title, short, full: txt(f, 'full', 5000), version, size: files.apk[0].data.length, featured: yes(f.featured), downloads: 0, createdAt: now, updatedAt: now, apk: `apk/${id}-${rnd(3)}.apk`, icon: `${id}-icon-${rnd(3)}.${iconExt}`, screens: [] };
  try {
    await load();
    await put('img/' + g.icon, files.icon[0].data, IMG_MIME[iconExt]);
    for (let i = 0; i < shots.length; i++) { const k = `${id}-s${i + 1}-${rnd(3)}.${shotExt[i]}`; await put('img/' + k, shots[i].data, IMG_MIME[shotExt[i]]); g.screens.push(k); }
    await put(g.apk, files.apk[0].data, 'application/vnd.android.package-archive');
    await locked(async () => { db.games.push(g); try { await save(); } catch (e) { db.games = db.games.filter((x) => x.id !== id); throw e; } });
  } catch (e) { await Promise.all(written.map((k) => store.del(k))); throw e; }
  json(res, 200, { ok: true, game: pub(g) });
}

async function updateGame(req, res, id) {
  const d = await load();
  const g = d.games.find((x) => x.id === id);
  if (!g) throw bad('Гру не знайдено', 404);
  const { fields: f, files } = await readForm(req);
  const before = JSON.parse(JSON.stringify(g)), next = JSON.parse(JSON.stringify(g));
  for (const [k, max] of [['title', 80], ['short', 160], ['version', 20]]) if (k in f) { next[k] = txt(f, k, max); if (!next[k]) throw bad('Назва, короткий опис і версія не можуть бути порожніми'); }
  if ('full' in f) next.full = txt(f, 'full', 5000);
  if ('featured' in f) next.featured = yes(f.featured);
  let rm = []; try { rm = JSON.parse(f.removeScreens || '[]'); } catch {}
  rm = (Array.isArray(rm) ? rm : []).filter((k) => before.screens.includes(k));
  next.screens = before.screens.filter((k) => !rm.includes(k));
  const newShots = files.screens || [];
  if (next.screens.length + newShots.length > MAX_SCREENS) throw bad('Максимум 8 скріншотів');
  const newShotExt = newShots.map(checkImg);
  const iconExt = files.icon ? checkImg(files.icon[0]) : null;
  if (files.apk) checkApk(files.apk[0]);
  const written = [], obsolete = rm.map((k) => 'img/' + k);
  const put = async (key, buf, type) => { await store.put(key, buf, type); written.push(key); };
  try {
    if (files.icon) { next.icon = `${id}-icon-${rnd(3)}.${iconExt}`; await put('img/' + next.icon, files.icon[0].data, IMG_MIME[iconExt]); obsolete.push('img/' + before.icon); }
    for (let i = 0; i < newShots.length; i++) { const k = `${id}-s-${rnd(4)}.${newShotExt[i]}`; await put('img/' + k, newShots[i].data, IMG_MIME[newShotExt[i]]); next.screens.push(k); }
    if (files.apk) { next.apk = `apk/${id}-${rnd(3)}.apk`; next.size = files.apk[0].data.length; await put(next.apk, files.apk[0].data, 'application/vnd.android.package-archive'); obsolete.push(before.apk); }
    if (files.apk || next.version !== before.version) next.updatedAt = Date.now();
    await locked(async () => { Object.assign(g, next); try { await save(); } catch (e) { Object.assign(g, before); throw e; } });
  } catch (e) { await Promise.all(written.map((k) => store.del(k))); throw e; }
  await Promise.all(obsolete.map((k) => store.del(k)));
  json(res, 200, { ok: true, game: pub(g) });
}

async function deleteGame(res, id) {
  const d = await load();
  const g = d.games.find((x) => x.id === id);
  if (!g) throw bad('Гру не знайдено', 404);
  await locked(async () => { d.games = d.games.filter((x) => x.id !== id); try { await save(); } catch (e) { d.games.push(g); throw e; } });
  await Promise.all([g.apk, 'img/' + g.icon, ...g.screens.map((k) => 'img/' + k)].map((k) => store.del(k)));
  json(res, 200, { ok: true });
}

async function login(req, res) {
  if (!E.ADMIN_PASSWORD) throw bad('Адмінку не налаштовано: у Render додайте змінну ADMIN_PASSWORD', 503);
  const ip = clientIp(req), f = fails.get(ip) || { n: 0, until: 0 };
  if (f.until > Date.now()) throw bad('Забагато спроб. Зачекайте 15 хвилин.', 429);
  const body = await readBody(req, 2048);
  let pw = ''; try { pw = String(JSON.parse(body.toString() || '{}').password || ''); } catch {}
  const h = (s) => crypto.createHash('sha256').update(s).digest();
  if (!crypto.timingSafeEqual(h(pw), h(E.ADMIN_PASSWORD))) {
    if (failWaiting >= 40) throw bad('Забагато спроб. Спробуйте пізніше.', 429);
    f.n++; if (f.n >= 5) { f.until = Date.now() + 15 * 60e3; f.n = 0; }
    fails.set(ip, f);
    failWaiting++; failQueue = failQueue.then(() => sleep(700)); await failQueue; failWaiting--;
    throw bad('Невірний пароль', 401);
  }
  fails.delete(ip);
  res.setHeader('Set-Cookie', `kp_s=${makeToken()}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800${secure(req) ? '; Secure' : ''}`);
  json(res, 200, { ok: true });
}

function sendStream(req, res, o, headers) {
  res.writeHead(200, { ...headers, ...(o.length ? { 'Content-Length': o.length } : {}) });
  if (req.method === 'HEAD') { o.stream.destroy(); return res.end(); }
  pipeline(o.stream, res, () => {});
}

/* ================= Маршрути ================= */
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'], '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'], '/admin.js': ['admin.js', 'text/javascript; charset=utf-8'],
  '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'], '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/icon-192.png': ['icon-192.png', 'image/png'], '/icon-512.png': ['icon-512.png', 'image/png'],
};
const fileCache = new Map();
async function staticFile(res, file, type, extra) {
  let b = fileCache.get(file);
  if (!b) { b = await fs.promises.readFile(path.join(__dirname, file)); fileCache.set(file, b); }
  send(res, 200, b, { 'Content-Type': type, 'Cache-Control': 'no-cache', ...extra });
}

async function handle(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'");
  const p = new URL(req.url, 'http://x').pathname.replace(/(.)\/+$/, '$1'), m = req.method === 'HEAD' ? 'GET' : req.method;
  let r;
  if (m === 'GET') {
    if (p === '/healthz') return send(res, 200, 'ok', { 'Content-Type': 'text/plain' });
    if (p === '/api/games') { const d = await load(); return json(res, 200, d.games.slice().sort((a, b) => b.createdAt - a.createdAt).map(pub)); }
    if ((r = p.match(/^\/media\/([A-Za-z0-9._-]+)$/))) {
      const ext = r[1].split('.').pop(), o = IMG_MIME[ext] && await store.get('img/' + r[1]);
      if (!o) return send(res, 404, 'Не знайдено');
      return sendStream(req, res, o, { 'Content-Type': IMG_MIME[ext], 'Cache-Control': 'public, max-age=31536000, immutable' });
    }
    if ((r = p.match(/^\/download\/([a-f0-9]+)$/))) {
      const d = await load(), g = d.games.find((x) => x.id === r[1]);
      const o = g && await store.get(g.apk);
      if (!o) return send(res, 404, 'Файл не знайдено');
      if (req.method === 'GET') { g.downloads = (g.downloads || 0) + 1; saveLater(); }
      const ascii = g.title.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
      const fallback = (ascii.length >= 3 ? ascii : 'KOZA_PLAY_game') + '-' + g.version.replace(/[^a-zA-Z0-9.-]+/g, '_');
      const utf = encodeURIComponent(g.title.replace(/[\\/:*?"<>|\r\n]+/g, ' ').trim() + ' ' + g.version).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
      return sendStream(req, res, o, { 'Content-Type': 'application/vnd.android.package-archive', 'Content-Disposition': `attachment; filename="${fallback}.apk"; filename*=UTF-8''${utf}.apk`, 'Cache-Control': 'no-store' });
    }
    if (p === '/api/admin/me') return json(res, 200, { ok: isAdmin(req), storage: store.kind, persistent: store.persistent });
    if (p === ADMIN_PATH) return staticFile(res, 'admin.html', 'text/html; charset=utf-8', { 'X-Robots-Tag': 'noindex, nofollow', 'Cache-Control': 'no-store' });
    if (STATIC[p]) return staticFile(res, STATIC[p][0], STATIC[p][1]);
    return send(res, 404, 'Не знайдено', { 'Content-Type': 'text/plain; charset=utf-8' });
  }
  if (p === '/api/admin/login' && m === 'POST') return login(req, res);
  if (p === '/api/admin/logout' && m === 'POST') { res.setHeader('Set-Cookie', 'kp_s=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0'); return json(res, 200, { ok: true }); }
  if (p === '/api/admin/games' && m === 'POST') { needAdmin(req); return createGame(req, res); }
  if ((r = p.match(/^\/api\/admin\/games\/([a-f0-9]+)$/))) {
    if (m === 'PUT') { needAdmin(req); return updateGame(req, res, r[1]); }
    if (m === 'DELETE') { needAdmin(req); return deleteGame(res, r[1]); }
  }
  return send(res, 404, 'Не знайдено', { 'Content-Type': 'text/plain; charset=utf-8' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    if (!e.status) console.error(e);
    if (res.headersSent) return res.destroy();
    json(res, e.status || 500, { error: e.status ? e.message : 'Помилка сервера' });
  });
});
server.requestTimeout = 0; server.headersTimeout = 30000; server.keepAliveTimeout = 65000;

if (require.main === module) {
  const port = E.PORT || 3000;
  server.listen(port, () => {
    console.log(`KOZA PLAY працює на порту ${port}. Сховище: ${store.kind}${store.persistent ? '' : ' (ТИМЧАСОВЕ!)'}. Адмінка: ${ADMIN_PATH}`);
    if (!E.ADMIN_PASSWORD) console.warn('УВАГА: не задано ADMIN_PASSWORD — адмінка вимкнена.');
    if (!E.SESSION_SECRET) console.warn('УВАГА: не задано SESSION_SECRET — після перезапуску доведеться входити заново.');
    if (!store.persistent) console.warn('УВАГА: S3_* не налаштовано — ігри зберігатимуться тимчасово і зникнуть після перезапуску.');
    load().catch(() => {});
  });
  const stop = async () => { try { if (saveTimer) clearTimeout(saveTimer); if (db) await locked(save); } catch {} process.exit(0); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
