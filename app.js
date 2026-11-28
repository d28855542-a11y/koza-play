(() => {
  const app = document.getElementById('app'), q = document.getElementById('q'), lb = document.getElementById('lb');
  let games = [];
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const mb = (b) => (b / 1048576).toFixed(1) + ' МБ';
  const dt = (t) => new Date(t).toLocaleDateString('uk-UA', { day: 'numeric', month: 'long', year: 'numeric' });
  const card = (g) => `<a class="card" href="#/g/${g.id}"><img loading="lazy" src="${g.icon}" alt=""><b>${esc(g.title)}</b><small>${esc(g.short)}</small><i>${mb(g.size)}</i></a>`;
  const feat = (g) => `<a class="feat" href="#/g/${g.id}"><img src="${g.icon}" alt=""><span><b>${esc(g.title)}</b><small>${esc(g.short)}</small></span></a>`;
  const grid = (list) => `<div class="grid">${list.map(card).join('')}</div>`;

  function home() {
    const term = q.value.trim().toLowerCase();
    if (term) {
      const r = games.filter((g) => (g.title + ' ' + g.short).toLowerCase().includes(term));
      app.innerHTML = `<h2>Результати пошуку</h2>` + (r.length ? grid(r) : '<p class="empty">Нічого не знайдено</p>');
      return;
    }
    if (!games.length) { app.innerHTML = '<p class="empty">Тут скоро з’являться перші ігри.</p>'; return; }
    const f = games.filter((g) => g.featured);
    app.innerHTML =
      (f.length ? `<h2>Рекомендовані</h2><div class="hrow">${f.map(feat).join('')}</div>` : '') +
      `<h2>Новинки</h2><div class="hrow">${games.slice(0, 10).map((g) => `<div style="flex:0 0 104px">${card(g)}</div>`).join('')}</div>` +
      `<h2>Усі ігри</h2>${grid(games)}`;
  }

  function page(id) {
    const g = games.find((x) => x.id === id);
    if (!g) { app.innerHTML = '<a class="back" href="#/">← Назад</a><p class="empty">Гру не знайдено</p>'; return; }
    document.title = g.title + ' — KOZA PLAY';
    app.innerHTML = `<a class="back" href="#/">← Назад</a>
      <div class="hero"><img src="${g.icon}" alt=""><div><h1>${esc(g.title)}</h1><p>${esc(g.short)}</p></div></div>
      <a class="btn" href="/download/${g.id}">Завантажити</a>
      <div class="stats"><div><b>${esc(g.version)}</b><small>Версія</small></div><div><b>${mb(g.size)}</b><small>Розмір APK</small></div><div><b>${dt(g.updatedAt)}</b><small>Оновлено</small></div></div>
      ${g.screenshots.length ? `<div class="shots">${g.screenshots.map((s) => `<img loading="lazy" src="${s}" alt="Скріншот">`).join('')}</div>` : ''}
      <h2>Про гру</h2><div class="desc">${esc(g.full || g.short)}</div>
      <p class="note">Після завантаження відкрийте APK. Якщо Android попросить — дозвольте встановлення з цього джерела.</p>`;
  }

  function route() {
    document.title = 'KOZA PLAY — ігри для Android';
    const m = location.hash.match(/^#\/g\/([a-z0-9]+)$/);
    m ? page(m[1]) : home();
    window.scrollTo(0, 0);
  }

  q.addEventListener('input', () => { if (location.hash !== '' && location.hash !== '#/') location.hash = '#/'; else home(); });
  window.addEventListener('hashchange', route);
  app.addEventListener('click', (e) => {
    const im = e.target.closest('.shots img');
    if (im) { lb.innerHTML = `<img src="${im.src}" alt="">`; lb.hidden = false; }
  });
  lb.addEventListener('click', () => { lb.hidden = true; });

  fetch('/api/games').then((r) => r.json()).then((d) => { games = d; route(); })
    .catch(() => { app.innerHTML = '<p class="empty">Не вдалося завантажити ігри. Перевірте інтернет.</p>'; });

  let dp; const inst = document.getElementById('inst');
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); dp = e; inst.hidden = false; });
  inst.addEventListener('click', async () => { if (!dp) return; dp.prompt(); await dp.userChoice; dp = null; inst.hidden = true; });
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
})();
