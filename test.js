'use strict';
/* Автотест KOZA PLAY: node test.js  (без зовнішніх залежностей) */
const http = require('http'), crypto = require('crypto'), fs = require('fs'), os = require('os'), path = require('path');
const { spawn } = require('child_process');
const { signV4 } = require('./server.js');
const sha = (d) => crypto.createHash('sha256').update(d).digest('hex');
let pass = 0, failN = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓ ' + m); } else { failN++; console.log('  ✗ ПРОВАЛ: ' + m); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* 1. Підпис AWS SigV4 проти офіційного тестового вектора AWS */
(function sigVector() {
  console.log('SigV4 (офіційний вектор AWS)');
  const a = signV4({ method: 'GET', path: '/test.txt', headers: { host: 'examplebucket.s3.amazonaws.com', range: 'bytes=0-9', 'x-amz-content-sha256': 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', 'x-amz-date': '20130524T000000Z' },
    payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', region: 'us-east-1', accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', date: '20130524T000000Z' });
  ok(a.endsWith('Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41'), 'підпис збігається з еталоном AWS');
})();

/* Мок S3-сервера (перевіряє підпис та хеш тіла) */
function mockS3(port) {
  const objs = new Map(); const stats = { bad: 0, put: 0 };
  const srv = http.createServer((req, res) => {
    const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => {
      const body = Buffer.concat(c), h = req.headers;
      const hashOk = h['x-amz-content-sha256'] === sha(body);
      const re = signV4({ method: req.method, path: req.url, headers: { host: h.host, 'x-amz-content-sha256': h['x-amz-content-sha256'], 'x-amz-date': h['x-amz-date'] }, payloadHash: h['x-amz-content-sha256'], region: 'auto', accessKeyId: 'TESTKEY', secretAccessKey: 'TESTSECRET', date: h['x-amz-date'] });
      if (!hashOk || re !== h.authorization) { stats.bad++; res.writeHead(403); return res.end('SignatureDoesNotMatch'); }
      if (req.method === 'PUT') { stats.put++; objs.set(req.url, { body, type: h['content-type'] }); res.writeHead(200); return res.end(); }
      if (req.method === 'GET') { const o = objs.get(req.url); if (!o) { res.writeHead(404); return res.end('<Error>NoSuchKey</Error>'); } res.writeHead(200, { 'Content-Type': o.type, 'Content-Length': o.body.length }); return res.end(o.body); }
      if (req.method === 'DELETE') { objs.delete(req.url); res.writeHead(204); return res.end(); }
      res.writeHead(405); res.end();
    });
  });
  return new Promise((r) => srv.listen(port, () => r({ srv, objs, stats })));
}

const PORT = 9102, B = `http://127.0.0.1:${PORT}`, ADMIN = '/tajna-x7';
const PNG = (n, seed) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.createHash('sha256').update(seed).digest(), crypto.randomBytes(n)]);
const APK = (n) => Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), crypto.randomBytes(n)]);

function start(env) {
  const p = spawn('node', ['server.js'], { env: { ...process.env, PORT, ADMIN_PASSWORD: 'Test-Parol-12345', SESSION_SECRET: 'x'.repeat(40), ADMIN_PATH: ADMIN, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.out = ''; p.stdout.on('data', (d) => (p.out += d)); p.stderr.on('data', (d) => (p.out += d));
  return p;
}
async function ready() { for (let i = 0; i < 50; i++) { try { const r = await fetch(B + '/healthz'); if (r.ok) return; } catch {} await sleep(100); } throw new Error('сервер не стартував'); }
const stop = (p) => new Promise((r) => { p.on('exit', r); p.kill('SIGTERM'); });

const form = (o) => { const fd = new FormData(); for (const [k, v] of Object.entries(o)) { if (Array.isArray(v)) v.forEach((f) => fd.append(k, new Blob([f.data]), f.name)); else if (v && v.data) fd.append(k, new Blob([v.data]), v.name); else fd.append(k, v); } return fd; };

async function suite(name, env) {
  console.log('\n=== ' + name + ' ===');
  let p = start(env); await ready();
  const j = async (u, o) => { const r = await fetch(B + u, o); let b = null; try { b = await r.clone().json(); } catch {} return { r, b }; };
  let cookie = '';
  const H = () => ({ Cookie: cookie });

  ok((await j('/api/games')).b.length === 0, 'порожній список ігор спочатку');
  ok((await j('/api/admin/games', { method: 'POST', body: form({ title: 'x' }) })).r.status === 401, 'додавання без входу → 401');
  ok((await j('/api/admin/games/abc123', { method: 'PUT', body: form({ title: 'x' }) })).r.status === 401, 'редагування без входу → 401');
  ok((await j('/api/admin/games/abc123', { method: 'DELETE' })).r.status === 401, 'видалення без входу → 401');
  ok((await j('/api/admin/games', { method: 'POST', headers: { Cookie: 'kp_s=aaa.bbb' }, body: form({ title: 'x' }) })).r.status === 401, 'підроблений cookie → 401');
  const bad = await j('/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'wrong' }) });
  ok(bad.r.status === 401 && !bad.r.headers.get('set-cookie'), 'хибний пароль → 401, без cookie');
  const li = await j('/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'Test-Parol-12345' }) });
  const sc = li.r.headers.get('set-cookie') || '';
  ok(li.r.status === 200 && /HttpOnly/.test(sc) && /SameSite=Strict/.test(sc), 'правильний пароль → вхід, cookie HttpOnly+SameSite=Strict');
  cookie = sc.split(';')[0];
  ok((await j('/api/admin/me', { headers: H() })).b.ok === true, '/me підтверджує вхід');

  // створення
  const icon = PNG(2000, 'i'), s1 = PNG(5000, 's1'), s2 = PNG(5000, 's2'), apk = APK(3 * 1024 * 1024);
  const cr = await j('/api/admin/games', { method: 'POST', headers: H(), body: form({ title: 'Коза Раннер', short: 'Біжи, козо!', full: 'Довгий опис\nз рядками', version: '1.0.0', featured: '1', icon: { data: icon, name: 'i.png' }, screens: [{ data: s1, name: 'a.png' }, { data: s2, name: 'b.png' }], apk: { data: apk, name: 'game.apk' } }) });
  ok(cr.r.status === 200 && cr.b.game.id, 'створення гри з іконкою, 2 скріншотами та APK → 200');
  const g = cr.b.game;
  let list = (await j('/api/games')).b;
  ok(list.length === 1 && list[0].title === 'Коза Раннер' && list[0].featured && list[0].size === apk.length && list[0].screenshots.length === 2, 'гра з’явилась у списку з правильними полями');
  ok(!JSON.stringify(list).includes('apk/'), 'API не розкриває ключі сховища');
  const ic = await fetch(B + g.icon); ok(ic.headers.get('content-type') === 'image/png' && Buffer.from(await ic.arrayBuffer()).equals(icon), 'іконка віддається без змін');
  const sh = await fetch(B + list[0].screenshots[1]); ok(Buffer.from(await sh.arrayBuffer()).equals(s2), 'скріншот віддається без змін');
  const dl = await fetch(B + '/download/' + g.id);
  ok(dl.headers.get('content-type') === 'application/vnd.android.package-archive' && /attachment; filename="[^"]*\.apk"/.test(dl.headers.get('content-disposition')), 'завантаження: правильні заголовки APK');
  const cd = dl.headers.get('content-disposition'); const fnm = decodeURIComponent(/filename\*=UTF-8''([^;]+)/.exec(cd)[1]); ok(fnm === 'Коза Раннер 1.0.0.apk', 'ім’я файлу українською передається (filename*): ' + fnm);
  ok(Buffer.from(await dl.arrayBuffer()).equals(apk), 'завантажений APK ідентичний завантаженому (байт у байт, 3 МБ)');

  // валідація
  const t = async (o, msg, st = 400) => { const r = await j('/api/admin/games', { method: 'POST', headers: H(), body: form({ title: 'T', short: 'S', version: '1', icon: { data: icon, name: 'i.png' }, apk: { data: apk, name: 'a.apk' }, ...o }) }); ok(r.r.status === st, msg + ' → ' + r.r.status + (r.b?.error ? ' («' + r.b.error + '»)' : '')); };
  await t({ apk: { data: Buffer.from('not an apk at all'), name: 'a.apk' } }, 'файл без підпису APK відхилено');
  await t({ apk: { data: APK(100), name: 'a.txt' } }, 'розширення не .apk відхилено');
  await t({ apk: { data: APK(41 * 1024 * 1024), name: 'big.apk' } }, 'APK 41 МБ відхилено');
  await t({ icon: { data: Buffer.from('<html>evil</html> padding padding'), name: 'i.png' } }, 'не-картинка як іконка відхилена');
  await t({ title: '' }, 'порожня назва відхилена');
  ok((await j('/api/admin/games', { method: 'POST', headers: { ...H(), Origin: 'https://evil.example' }, body: form({ title: 'T' }) })).r.status === 403, 'запит з чужого Origin → 403 (захист від CSRF)');
  ok((await j('/api/games')).b.length === 1, 'невдалі спроби не створили зайвих ігор');

  // редагування
  const keep = list[0].screenshots[0].split('/').pop(), drop = list[0].screenshots[1].split('/').pop();
  const s3 = PNG(4000, 's3'), apk2 = APK(1024 * 1024);
  const up = await j('/api/admin/games/' + g.id, { method: 'PUT', headers: H(), body: form({ title: 'Коза Раннер 2', version: '1.1.0', featured: '0', removeScreens: JSON.stringify([drop]), screens: [{ data: s3, name: 'c.png' }], apk: { data: apk2, name: 'new.apk' } }) });
  ok(up.r.status === 200, 'редагування (текст + скріншоти + новий APK) → 200');
  list = (await j('/api/games')).b; const e = list[0];
  ok(e.title === 'Коза Раннер 2' && e.version === '1.1.0' && !e.featured && e.short === 'Біжи, козо!' && e.size === apk2.length, 'поля змінено, незмінені збережено');
  ok(e.updatedAt > e.createdAt, 'дату оновлення змінено');
  ok(e.screenshots.length === 2 && e.screenshots[0].endsWith(keep), 'видалений скріншот прибрано, новий додано');
  ok((await fetch(B + '/media/' + drop)).status === 404, 'файл видаленого скріншота зник зі сховища');
  ok(Buffer.from(await (await fetch(B + '/download/' + g.id)).arrayBuffer()).equals(apk2), 'після редагування віддається НОВИЙ APK');
  const feat = await j('/api/admin/games/' + g.id, { method: 'PUT', headers: H(), body: form({ featured: '1' }) });
  ok(feat.b.game.featured === true && feat.b.game.title === 'Коза Раннер 2', 'перемикання «Рекомендована» не чіпає інші поля');
  ok((await j('/api/admin/games/aaaaaa', { method: 'PUT', headers: H(), body: form({ title: 'x' }) })).r.status === 404, 'редагування неіснуючої гри → 404');

  // збереження після перезапуску
  await stop(p); p = start(env); await ready();
  list = (await j('/api/games')).b;
  ok(list.length === 1 && list[0].title === 'Коза Раннер 2' && list[0].version === '1.1.0', 'ПІСЛЯ ПЕРЕЗАПУСКУ сервера гра на місці');
  ok(Buffer.from(await (await fetch(B + '/download/' + g.id)).arrayBuffer()).equals(apk2), 'після перезапуску APK скачується без змін');
  ok(list[0].downloads >= 2, 'лічильник завантажень збережено при вимкненні (' + list[0].downloads + ')');
  const me2 = await j('/api/admin/me', { headers: H() }); ok(me2.b.ok, 'сесія переживає перезапуск (SESSION_SECRET заданий)');

  // видалення
  const iconKey = list[0].icon;
  const dr = await j('/api/admin/games/' + g.id, { method: 'DELETE', headers: H() });
  ok(dr.r.status === 200, 'видалення → 200');
  ok((await j('/api/games')).b.length === 0 && (await fetch(B + '/download/' + g.id)).status === 404 && (await fetch(B + iconKey)).status === 404, 'гру, APK та іконку видалено');

  // сторінки
  ok((await fetch(B + '/')).status === 200, 'головна сторінка відкривається');
  ok((await fetch(B + ADMIN)).status === 200 && (await fetch(B + ADMIN)).headers.get('x-robots-tag').includes('noindex'), 'адмінка за секретною адресою відкривається (noindex)');
  ok((await fetch(B + '/admin')).status === 404 && (await fetch(B + '/admin.html')).status === 404, 'стандартні /admin і /admin.html недоступні');
  const pub = await (await fetch(B + '/')).text() + await (await fetch(B + '/app.js')).text() + await (await fetch(B + '/admin.js')).text() + await (await fetch(B + ADMIN)).text();
  ok(!pub.includes('Test-Parol-12345') && !pub.includes('TESTSECRET'), 'пароль і ключі не потрапляють у код сайту');
  ok((await fetch(B + '/server.js')).status === 404 && (await fetch(B + '/package.json')).status === 404 && (await fetch(B + '/test.js')).status === 404, 'server.js/package.json не віддаються');
  ok((await fetch(B + '/media/..%2Fserver.js')).status === 404 && (await fetch(B + '/media/x.js')).status === 404, 'обхід каталогів заблоковано');
  ok((await fetch(B + '/manifest.webmanifest')).headers.get('content-type').includes('manifest'), 'manifest PWA віддається');

  // блокування перебору (останнім)
  let last; for (let i = 0; i < 6; i++) last = await j('/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'nope' + i }) });
  ok(last.r.status === 429, 'після 5 хибних паролів вхід блокується (429)');
  const good = await j('/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'Test-Parol-12345' }) });
  ok(good.r.status === 429, 'під час блокування навіть правильний пароль не пускає');
  await stop(p);
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koza-'));
  await suite('ЛОКАЛЬНЕ СХОВИЩЕ (DATA_DIR)', { DATA_DIR: dir });
  const m = await mockS3(9101);
  await suite('S3-СХОВИЩЕ (мок із перевіркою підпису SigV4)', { S3_ENDPOINT: 'http://127.0.0.1:9101', S3_BUCKET: 'koza', S3_REGION: 'auto', S3_ACCESS_KEY_ID: 'TESTKEY', S3_SECRET_ACCESS_KEY: 'TESTSECRET' });
  ok(m.stats.bad === 0 && m.stats.put > 0, `S3: усі ${m.stats.put} запитів PUT підписані правильно, відхилених підписів: ${m.stats.bad}`);
  ok(m.objs.size === 1 && [...m.objs.keys()][0].endsWith('data/games.json'), 'S3: після видалення гри у сховищі лишився лише games.json');
  m.srv.close();
  console.log(`\nПідсумок: ${pass} успішно, ${failN} провалено`);
  process.exit(failN ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
