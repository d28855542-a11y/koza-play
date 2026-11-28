(() => {
  const R = document.getElementById('root');
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const MAX = 40 * 1048576;
  async function api(url, opt) {
    const r = await fetch(url, { credentials: 'same-origin', ...opt });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || 'Помилка ' + r.status), { status: r.status });
    return j;
  }
  const guard = (e) => { if (e.status === 401) login(); else alert(e.message); };

  function login() {
    R.innerHTML = `<form id="lf" class="box"><h1>KOZA PLAY</h1><p style="margin:0;color:var(--m)">Вхід для адміністратора</p>
      <input id="pw" type="password" placeholder="Пароль" autocomplete="current-password" required>
      <button class="btn">Увійти</button><p id="err" class="err"></p></form>`;
    document.getElementById('lf').onsubmit = async (e) => {
      e.preventDefault();
      const err = document.getElementById('err'); err.textContent = '';
      try {
        await api('/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: document.getElementById('pw').value }) });
        dash();
      } catch (x) { err.textContent = x.message; }
    };
  }

  async function dash(msg) {
    let list = [], me = {}, problem = '';
    try { me = await api('/api/admin/me'); } catch {}
    try { list = await api('/api/games'); } catch (e) { problem = e.message; }
    R.innerHTML = `<div class="row" style="margin-bottom:14px"><h1 style="margin:0;font-size:26px">Керування</h1><button id="out" class="mini">Вийти</button></div>
      ${me.storage === 'local' && !me.persistent ? '<p class="warn">⚠ Сховище не налаштовано: ігри зникнуть після перезапуску сайту. Додайте змінні S3_* у Render (див. інструкцію).</p>' : ''}
      ${problem ? `<p class="warn">⚠ ${esc(problem)}</p>` : ''}
      ${msg ? `<p class="ok">${esc(msg)}</p>` : ''}
      <button id="add" class="btn big">+ Додати гру</button>
      <h2>Опубліковані (${list.length})</h2>
      ${list.map((g) => `<div class="item"><img src="${g.icon}" alt=""><div><b>${esc(g.title)}</b><small>v${esc(g.version)} · ${g.downloads} завант.</small></div>
        <button class="mini" data-f="${g.id}" title="Рекомендована">${g.featured ? '★' : '☆'}</button>
        <button class="mini" data-e="${g.id}">Змінити</button><button class="mini red" data-d="${g.id}">✕</button></div>`).join('') || '<p class="empty">Ігор ще немає</p>'}
      <p class="note" style="margin-top:20px"><a href="/" style="color:var(--g)">Відкрити магазин</a></p>`;
    document.getElementById('add').onclick = () => form();
    document.getElementById('out').onclick = async () => { await api('/api/admin/logout', { method: 'POST' }).catch(() => {}); login(); };
    const byId = (id) => list.find((g) => g.id === id);
    R.querySelectorAll('[data-e]').forEach((b) => b.onclick = () => form(byId(b.dataset.e)));
    R.querySelectorAll('[data-f]').forEach((b) => b.onclick = () => {
      const fd = new FormData(); fd.append('featured', byId(b.dataset.f).featured ? '0' : '1');
      api('/api/admin/games/' + b.dataset.f, { method: 'PUT', body: fd }).then(() => dash()).catch(guard);
    });
    R.querySelectorAll('[data-d]').forEach((b) => b.onclick = () => {
      if (confirm('Видалити «' + byId(b.dataset.d).title + '» назавжди?')) api('/api/admin/games/' + b.dataset.d, { method: 'DELETE' }).then(() => dash('Гру видалено')).catch(guard);
    });
  }

  function form(g) {
    const edit = !!g, removed = new Set();
    R.innerHTML = `<button id="bk" class="mini" style="margin-bottom:12px">← Назад</button><h1 style="margin:0 0 14px;font-size:26px">${edit ? 'Редагувати гру' : 'Нова гра'}</h1>
      <form id="gf">
        <label>Назва<input type="text" name="title" maxlength="80" required value="${esc(g?.title)}"></label>
        <label>Короткий опис<input type="text" name="short" maxlength="160" required value="${esc(g?.short)}"></label>
        <label>Повний опис<textarea name="full" rows="6" maxlength="5000">${esc(g?.full)}</textarea></label>
        <label>Версія<input type="text" name="version" maxlength="20" placeholder="1.0.0" required value="${esc(g?.version)}"></label>
        ${edit ? `<div><b style="font-size:14px">Поточна іконка</b><br><img src="${g.icon}" alt="" style="width:64px;height:64px;border-radius:16px;margin-top:6px"></div>` : ''}
        <label>${edit ? 'Нова іконка (необов’язково)' : 'Іконка'}<input type="file" name="icon" accept="image/*" ${edit ? '' : 'required'}></label>
        ${edit && g.screenshots.length ? `<div><b style="font-size:14px">Скріншоти (натисніть, щоб видалити)</b><div class="shots" id="cur" style="margin-top:8px">${g.screenshots.map((s) => `<img src="${s}" data-k="${esc(s.split('/').pop())}" style="height:120px" alt="">`).join('')}</div></div>` : ''}
        <label>${edit ? 'Додати скріншоти' : 'Скріншоти геймплею'} (до 8)<input type="file" name="screens" accept="image/*" multiple></label>
        <label>${edit ? 'Новий APK (необов’язково, до 40 МБ)' : 'APK-файл (до 40 МБ)'}<input type="file" name="apk" ${edit ? '' : 'required'}></label>
        <label class="chk"><input type="checkbox" id="ft" ${g?.featured ? 'checked' : ''}> Показати в «Рекомендованих»</label>
        <div class="bar" id="bar" hidden><i></i></div>
        <p id="err" class="err"></p>
        <button class="btn" id="go">${edit ? 'Зберегти зміни' : 'Опублікувати'}</button>
      </form>`;
    document.getElementById('bk').onclick = () => dash();
    const cur = document.getElementById('cur');
    if (cur) cur.onclick = (e) => { const im = e.target.closest('img'); if (!im) return; const k = im.dataset.k; removed.has(k) ? removed.delete(k) : removed.add(k); im.style.opacity = removed.has(k) ? '.25' : '1'; };
    document.getElementById('gf').onsubmit = (e) => {
      e.preventDefault();
      const f = e.target, err = document.getElementById('err'); err.textContent = '';
      const apk = f.apk.files[0];
      if (apk && !/\.apk$/i.test(apk.name)) { err.textContent = 'Файл має бути .apk'; return; }
      if (apk && apk.size > MAX) { err.textContent = 'APK більший за 40 МБ'; return; }
      const fd = new FormData(f);
      fd.append('featured', document.getElementById('ft').checked ? '1' : '0');
      if (edit) fd.append('removeScreens', JSON.stringify([...removed]));
      const bar = document.getElementById('bar'), go = document.getElementById('go'), label = go.textContent;
      const reset = (m) => { err.textContent = m; go.disabled = false; go.textContent = label; bar.hidden = true; };
      bar.hidden = false; go.disabled = true; go.textContent = 'Завантаження…';
      const x = new XMLHttpRequest();
      x.open(edit ? 'PUT' : 'POST', edit ? '/api/admin/games/' + g.id : '/api/admin/games');
      x.upload.onprogress = (p) => { if (p.lengthComputable) { const v = Math.round(p.loaded / p.total * 100); bar.firstChild.style.width = v + '%'; go.textContent = 'Завантаження… ' + v + '%'; } };
      x.upload.onload = () => { go.textContent = 'Зберігаємо…'; };
      x.onload = () => {
        let j = {}; try { j = JSON.parse(x.responseText); } catch {}
        if (x.status === 200) return dash(edit ? 'Зміни збережено ✓' : 'Опубліковано ✓');
        if (x.status === 401) return login();
        reset(j.error || 'Помилка ' + x.status);
      };
      x.onerror = () => reset('Немає зв’язку із сервером. Спробуйте ще раз.');
      x.send(fd);
    };
  }

  api('/api/admin/me').then((m) => (m.ok ? dash() : login())).catch(login);
})();
