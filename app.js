'use strict';

/* ------------------------------------------------------------------ */
/* Nafea Player - renderer                                             */
/* ------------------------------------------------------------------ */

const $ = (sel, root) => (root || document).querySelector(sel);
const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

const VIEW_TITLES = {
  live: 'البث المباشر',
  movies: 'الأفلام',
  series: 'المسلسلات',
  playlists: 'السيرفرات',
  settings: 'الإعدادات',
  account: 'حسابي'
};

const S = {
  creds: null,          // { host, user, pass }
  base: '',
  user: null,           // user_info
  server: null,         // server_info
  view: 'live',
  cats: { live: [], movies: [], series: [] },
  cat: { live: 'all', movies: 'all', series: 'all' },
  items: { live: [], movies: [], series: [] },
  grouped: { live: {}, movies: {}, series: {} },
  loaded: { live: false, movies: false, series: false },
  cache: new Map(),
  search: '',
  hls: null,
  info: null,
  detail: null,         // { kind, data }
  playlists: [],        // saved Xtream servers
  activeId: null,
  remember: true,
  settings: { hwdec: 'auto', buffer: 'medium', quality: 'auto', aspect: 'auto' },
  lastPlay: null,
  seq: 0
};

/* ----------------------------- helpers ----------------------------- */

function esc(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normHost(raw) {
  let h = String(raw || '').trim();
  if (!h) return '';
  h = h.replace(/\s+/g, '');
  if (!/^https?:\/\//i.test(h)) h = 'http://' + h;
  h = h.replace(/\/+$/, '');
  h = h.replace(/\/player_api\.php.*$/i, '');
  return h;
}

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.hidden = true; }, 3200);
}

function show(el, on) { el.hidden = !on; }

/* ----------------------------- xtream ----------------------------- */

function apiUrl(params) {
  const q = new URLSearchParams(Object.assign({
    username: S.creds.user,
    password: S.creds.pass
  }, params || {}));
  return S.base + '/player_api.php?' + q.toString();
}

async function api(params) {
  const r = await window.nafea.get(apiUrl(params));
  if (!r.ok) {
    throw new Error(r.error === 'timeout' ? 'السيرفر مش بيرد (timeout)'
      : r.error === 'mixed-content' ? 'الصفحة دي شغالة على https وسيرفرك على http — لازم سيرفرك يدعم https عشان يشتغل من المتصفح'
      : r.error === 'cors' ? 'سيرفرك رفض الطلب من المتصفح (CORS) — المتصفح مش بيسمح للموقع يقرأ بيانات السيرفر. استخدم نسخة الويندوز'
      : 'مش قادر أوصل للسيرفر');
  }
  let data = null;
  try { data = JSON.parse(r.body); } catch (e) {
    throw new Error('رد السيرفر مش مفهوم — اتأكد من الهوست');
  }
  return data;
}

function liveUrl(id) { return S.base + '/live/' + encodeURIComponent(S.creds.user) + '/' + encodeURIComponent(S.creds.pass) + '/' + id + '.m3u8'; }
function vodUrl(id, ext) { return S.base + '/movie/' + encodeURIComponent(S.creds.user) + '/' + encodeURIComponent(S.creds.pass) + '/' + id + '.' + (ext || 'mp4'); }
function seriesUrl(id, ext) { return S.base + '/series/' + encodeURIComponent(S.creds.user) + '/' + encodeURIComponent(S.creds.pass) + '/' + id + '.' + (ext || 'mp4'); }

/* ----------------------------- login ----------------------------- */

function loginError(msg) {
  const box = $('#login-error');
  box.textContent = msg;
  box.hidden = !msg;
}

async function doLogin(hostRaw, user, pass, remember, quiet) {
  loginError('');
  const base = normHost(hostRaw);
  if (!base) { if (!quiet) loginError('اكتب الهوست بتاع السيرفر الأول'); return false; }
  if (!user || !pass) { if (!quiet) loginError('اكتب اسم المستخدم وكلمة المرور'); return false; }

  const btn = $('#btn-login');
  btn.disabled = true;
  const label = btn.textContent;
  btn.textContent = 'بيدخل…';

  try {
    S.creds = { host: base, user: user, pass: pass };
    S.base = base;
    /* Hand the redactor the exact values it must never print: the diagnostic
     * log carries playback URLs, and those put the login in the path. */
    try { if (window.nafea && window.nafea.setSecrets) window.nafea.setSecrets(user, pass); } catch (e) { /* ignore */ }

    const j = await api({});
    const ui = j && j.user_info;
    if (!ui || String(ui.auth) !== '1') {
      throw new Error('اليوزر أو الباسورد غلط — راجع بياناتك');
    }
    if (ui.status && !/active|trial|expired/i.test(String(ui.status))) {
      throw new Error('الحساب ' + ui.status + ' — مش نشط');
    }
    if (/expired|banned|disabled/i.test(String(ui.status || ''))) {
      throw new Error('الحساب ' + ui.status + ' — راجع مزوّد السيرفر');
    }

    S.user = ui;
    S.server = (j && j.server_info) || {};

    S.remember = !!remember;
    if (remember) {
      savePlaylist(base, user, pass);
      await persist();
    }

    enterApp();
    return true;
  } catch (e) {
    S.creds = null;
    S.base = '';
    if (!quiet) loginError(e.message || 'حصلت مشكلة في الدخول');
    return false;
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

function enterApp() {
  // A different server means different content: drop every cached list.
  S.cache = new Map();
  S.items = { live: [], movies: [], series: [] };
  S.grouped = { live: {}, movies: {}, series: {} };
  S.cats = { live: [], movies: [], series: [] };
  S.cat = { live: 'all', movies: 'all', series: 'all' };
  S.search = '';
  show($('#login'), false);
  show($('#app'), true);

  const srv = S.server && (S.server.url || S.server.host) ? String(S.server.url || S.server.host) : S.base.replace(/^https?:\/\//, '');
  $('#server-name').textContent = srv;
  $('#server-name').title = S.base;

  setView('live');
}

/* ----------------------------- data ----------------------------- */

function absUrl(u) {
  if (!u) return '';
  const s = String(u).trim();
  if (/^https?:\/\//i.test(s) || /^data:/i.test(s)) return s;
  if (s.charAt(0) === '/') return S.base + s;
  return S.base + '/' + s;
}

function normCats(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map((c) => ({ id: String(c.category_id != null ? c.category_id : ''), name: String(c.category_name || 'بدون اسم') }))
    .filter((c) => c.id !== '');
}

function mapItem(view, c) {
  if (view === 'live') {
    return {
      id: c.stream_id,
      name: String(c.name || 'قناة'),
      icon: c.stream_icon ? absUrl(c.stream_icon) : '',
      num: c.num,
      cat: String(c.category_id != null ? c.category_id : '')
    };
  }
  if (view === 'movies') {
    return {
      id: c.stream_id,
      name: String(c.name || 'فيلم'),
      icon: c.stream_icon ? absUrl(c.stream_icon) : '',
      rating: c.rating,
      ext: c.container_extension || 'mp4',
      cat: String(c.category_id != null ? c.category_id : '')
    };
  }
  return {
    id: c.series_id,
    name: String(c.name || 'مسلسل'),
    icon: c.cover ? absUrl(c.cover) : '',
    plot: c.plot || '',
    rating: c.rating,
    genre: c.genre || '',
    released: c.releaseDate || c.release_date || '',
    cat: String(c.category_id != null ? c.category_id : '')
  };
}

/* Real Xtream panels have dozens of categories and some of them ignore the
   category_id filter, so items are grouped here by their own category_id and the
   server's category names and order are kept exactly as returned. */
async function loadSection(view) {
  const catAction = view === 'live' ? 'get_live_categories' : (view === 'movies' ? 'get_vod_categories' : 'get_series_categories');
  const listAction = view === 'live' ? 'get_live_streams' : (view === 'movies' ? 'get_vod_streams' : 'get_series');

  const cats = await api({ action: catAction }).catch(() => []);
  const raw = await api({ action: listAction });

  const catList = normCats(cats);
  const items = (Array.isArray(raw) ? raw : []).map((c) => mapItem(view, c));

  const byCat = {};
  catList.forEach((c) => { byCat[c.id] = []; });
  const orphan = [];
  items.forEach((it) => {
    if (it.cat && byCat[it.cat]) byCat[it.cat].push(it);
    else orphan.push(it);
  });

  S.cats[view] = catList;
  S.items[view] = items;
  S.grouped[view] = { byCat: byCat, orphan: orphan, all: items };

  // default to the server's first real category, not a jumbled "everything" list
  const ids = catList.map((c) => c.id);
  if (!ids.length) S.cat[view] = 'all';
  else if (S.cat[view] === 'all' || ids.indexOf(S.cat[view]) === -1) S.cat[view] = ids[0];
}

function itemsForCurrentCat() {
  const view = S.view;
  const g = S.grouped[view];
  if (!g) return [];
  if (S.cat[view] === 'all') return g.all;
  return g.byCat[S.cat[view]] || [];
}

/* ----------------------------- render ----------------------------- */

function setView(view) {
  S.view = view;
  S.search = '';
  $('#search').value = '';
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  $('#view-title').textContent = VIEW_TITLES[view] || '';
  const plainView = (view === 'account' || view === 'playlists' || view === 'settings');
  $('#search').style.display = plainView ? 'none' : '';
  $('#chips').style.display = plainView ? 'none' : '';
  // Those screens carry their own heading: drop the whole top bar so no stale
  // search box, channel count or duplicate title is left behind.
  const topbar = document.querySelector('.topbar');
  if (topbar) topbar.style.display = plainView ? 'none' : '';
  if (plainView && $('#view-sub')) $('#view-sub').textContent = '';
  const panelBox = $('#player-panel');
  if (panelBox) {
    const hidePanel = (view === 'account' || view === 'playlists' || view === 'settings');
    panelBox.style.display = hidePanel ? 'none' : '';
  }

  if (view === 'account') {
    renderAccount();
    return;
  }
  if (view === 'playlists') {
    renderPlaylists();
    return;
  }
  if (view === 'settings') {
    renderSettings();
    return;
  }
  renderChips();
  renderContent();
}

function renderChips() {
  const box = $('#chips');
  box.innerHTML = '';
  const cats = S.cats[S.view] || [];
  if (!cats.length) { box.style.display = 'none'; return; }
  box.style.display = '';

  const all = document.createElement('button');
  all.className = 'chip' + (S.cat[S.view] === 'all' ? ' active' : '');
  all.textContent = 'الكل';
  all.dataset.cat = 'all';
  box.appendChild(all);

  const g = S.grouped[S.view] || { byCat: {} };
  cats.forEach((c) => {
    const b = document.createElement('button');
    b.className = 'chip' + (S.cat[S.view] === c.id ? ' active' : '');
    const n = (g.byCat && g.byCat[c.id]) ? g.byCat[c.id].length : 0;
    b.textContent = c.name + (n ? ' (' + n + ')' : '');
    b.dataset.cat = c.id;
    b.title = c.name;
    box.appendChild(b);
  });

  box.onclick = (ev) => {
    const btn = ev.target.closest('.chip');
    if (!btn) return;
    S.cat[S.view] = btn.dataset.cat;
    $$('.chip', box).forEach((x) => x.classList.toggle('active', x === btn));
    S.search = '';
    $('#search').value = '';
    paintGrid();
  };
}

function skeleton() {
  const box = $('#content');
  box.innerHTML = '';
  const g = document.createElement('div');
  g.className = 'skeleton-grid';
  for (let i = 0; i < 12; i++) {
    const d = document.createElement('div');
    d.className = 'skeleton';
    g.appendChild(d);
  }
  box.appendChild(g);
}

function emptyState(title, sub) {
  const box = $('#content');
  box.innerHTML = '<div class="empty"><div style="font-size:22px;margin-bottom:8px">📭</div>' +
    esc(title) + (sub ? '<div style="margin-top:6px;font-size:12px;color:#5f6c82">' + esc(sub) + '</div>' : '') + '</div>';
}

async function renderContent() {
  const view = S.view;
  const mySeq = ++S.seq;

  $('#view-sub').textContent = 'بيحمّل…';
  skeleton();

  try {
    await loadSection(view);
  } catch (e) {
    if (mySeq !== S.seq) return;
    $('#view-sub').textContent = '';
    emptyState('مش قادر أجيب المحتوى من السيرفر', e.message || '');
    return;
  }
  if (mySeq !== S.seq) return;

  renderChips();
  S.items[view] = S.grouped[view].all;
  paintGrid();
}

function placeholder() {
  const s = document.createElement('span');
  s.className = 'ph';
  s.innerHTML = '<svg viewBox="0 0 24 24" width="34" height="34" aria-hidden="true">' +
    '<rect x="2" y="5" width="20" height="14" rx="3" fill="none" stroke="currentColor" stroke-width="1.6"/>' +
    '<path d="M10 9.6l5 2.4-5 2.4z" fill="currentColor"/></svg>';
  return s;
}

function paintGrid() {
  const view = S.view;
  const all = itemsForCurrentCat();
  const q = S.search.trim().toLowerCase();
  const items = q ? all.filter((i) => i.name.toLowerCase().indexOf(q) !== -1) : all;

  $('#view-sub').textContent = items.length
    ? (items.length.toLocaleString('en-US') + ' ' + (view === 'live' ? 'قناة' : view === 'movies' ? 'فيلم' : 'مسلسل') + (q ? ' — نتيجة البحث' : ''))
    : '';

  const box = $('#content');
  box.innerHTML = '';

  if (!items.length) {
    emptyState(q ? 'مفيش نتايج للبحث ده' : 'القسم ده فاضي على السيرفر', q ? '' : 'جرّب قسم تاني');
    return;
  }

  const grid = document.createElement('div');
  grid.className = 'grid' + (view === 'live' ? ' live' : ' poster');

  const MAX = 800;
  items.slice(0, MAX).forEach((it) => {
    const card = document.createElement('button');
    card.className = 'card' + (view === 'live' ? '' : ' poster');
    card.type = 'button';

    const thumb = document.createElement('div');
    thumb.className = 'thumb';
    if (it.icon) {
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.src = it.icon;
      img.alt = '';
      img.addEventListener('error', () => {
        img.remove();
        thumb.appendChild(placeholder());
      });
      thumb.appendChild(img);
    } else {
      thumb.appendChild(placeholder());
    }
    if (view === 'live' && it.num) {
      const n = document.createElement('span');
      n.className = 'num';
      n.textContent = it.num;
      thumb.appendChild(n);
    }
    const play = document.createElement('span');
    play.className = 'play';
    play.textContent = '▶';
    thumb.appendChild(play);

    const nm = document.createElement('div');
    nm.className = 'cname';
    nm.textContent = it.name;

    card.appendChild(thumb);
    card.appendChild(nm);

    card.addEventListener('click', () => {
      if (view === 'live') playLive(it);
      else if (view === 'movies') openMovie(it);
      else openSeries(it);
    });

    grid.appendChild(card);
  });

  box.appendChild(grid);

  if (items.length > MAX) {
    const note = document.createElement('div');
    note.className = 'empty';
    note.textContent = 'بيتم عرض أول ' + MAX + ' عنصر من ' + items.length.toLocaleString('en-US') + ' — اختار قسم أضيق لو مش لاقي حاجة.';
    box.appendChild(note);
  }
}

/* ----------------------------- detail ----------------------------- */

function backButton(onBack) {
  const b = document.createElement('button');
  b.className = 'btn ghost';
  b.style.marginBottom = '16px';
  b.textContent = '→ رجوع';
  b.addEventListener('click', onBack);
  return b;
}

async function openMovie(item) {
  const box = $('#content');
  box.innerHTML = '<div class="empty">بيحمّل بيانات الفيلم…</div>';

  let info = null;
  try {
    const d = await api({ action: 'get_vod_info', vod_id: item.id });
    info = (d && d.info) || null;
  } catch (e) { /* optional */ }

  const plot = (info && (info.plot || info.description)) || '';
  const poster = (info && (info.movie_image || info.cover_big)) || item.icon;
  const ext = (info && info.container_extension) || item.ext || 'mp4';
  const genre = (info && info.genre) || '';
  const dur = (info && info.duration) || '';
  const rating = (info && (info.rating || item.rating)) || '';
  const cast = (info && info.cast) || '';
  const director = (info && info.director) || '';

  box.innerHTML = '';
  box.appendChild(backButton(() => { renderChips(); renderContent(); }));

  const wrap = document.createElement('div');
  wrap.className = 'detail';
  wrap.innerHTML =
    '<div class="poster">' + (poster ? '<img src="' + esc(poster) + '" alt="">' : '') + '</div>' +
    '<div class="info">' +
      '<h3>' + esc(item.name) + '</h3>' +
      '<div class="meta">' +
        (rating ? '<span>⭐ ' + esc(rating) + '</span>' : '') +
        (genre ? '<span>' + esc(genre) + '</span>' : '') +
        (dur ? '<span>' + esc(dur) + '</span>' : '') +
        (director ? '<span>إخراج: ' + esc(director) + '</span>' : '') +
        '<span>' + esc(ext.toUpperCase()) + '</span>' +
      '</div>' +
      '<div class="plot">' + esc(plot || 'مفيش وصف متاح للفيلم ده على السيرفر.') + '</div>' +
      (cast ? '<div class="about-text" style="margin-bottom:14px">بطولة: ' + esc(cast) + '</div>' : '') +
      '<div class="actions"></div>' +
    '</div>';

  const actions = wrap.querySelector('.actions');
  const playBtn = document.createElement('button');
  playBtn.className = 'btn primary';
  playBtn.style.width = 'auto';
  playBtn.textContent = '▶ تشغيل الفيلم';
  playBtn.addEventListener('click', () => playStream(vodUrl(item.id, ext), ext, item.name));
  actions.appendChild(playBtn);

  box.appendChild(wrap);
}

async function openSeries(item) {
  const box = $('#content');
  box.innerHTML = '<div class="empty">بيحمّل حلقات المسلسل…</div>';

  let data = null;
  try {
    data = await api({ action: 'get_series_info', series_id: item.id });
  } catch (e) { /* handled below */ }

  box.innerHTML = '';
  box.appendChild(backButton(() => { renderChips(); renderContent(); }));

  const wrap = document.createElement('div');
  wrap.className = 'detail';
  wrap.innerHTML =
    '<div class="poster">' + (item.icon ? '<img src="' + esc(item.icon) + '" alt="">' : '') + '</div>' +
    '<div class="info">' +
      '<h3>' + esc(item.name) + '</h3>' +
      '<div class="meta">' +
        (item.rating ? '<span>⭐ ' + esc(item.rating) + '</span>' : '') +
        (item.genre ? '<span>' + esc(item.genre) + '</span>' : '') +
        (item.released ? '<span>' + esc(String(item.released).slice(0, 4)) + '</span>' : '') +
      '</div>' +
      '<div class="plot">' + esc(item.plot || 'مفيش وصف متاح للمسلسل ده على السيرفر.') + '</div>' +
    '</div>';
  box.appendChild(wrap);

  const seasonsBox = document.createElement('div');
  seasonsBox.className = 'seasons';
  box.appendChild(seasonsBox);

  const episodes = (data && data.episodes) || {};
  const seasonKeys = Object.keys(episodes).sort((a, b) => Number(a) - Number(b));

  if (!seasonKeys.length) {
    seasonsBox.innerHTML = '<div class="empty">مفيش حلقات متاحة للمسلسل ده على السيرفر.</div>';
    return;
  }

  seasonKeys.forEach((sk) => {
    const list = Array.isArray(episodes[sk]) ? episodes[sk] : [];
    const t = document.createElement('div');
    t.className = 'season-title';
    t.textContent = 'الموسم ' + sk + ' — ' + list.length + ' حلقة';
    seasonsBox.appendChild(t);

    list.forEach((ep) => {
      const ext = ep.container_extension || 'mp4';
      const num = ep.episode_num != null ? ep.episode_num : '';
      const title = (ep.title && String(ep.title).trim()) ? String(ep.title) : ('حلقة ' + num);
      const row = document.createElement('div');
      row.className = 'ep';
      row.innerHTML =
        '<div class="ep-num">' + esc(num) + '</div>' +
        '<div class="ep-name">' + esc(title) + '</div>' +
        '<div class="ep-play">▶ تشغيل</div>';
      row.addEventListener('click', () => {
        playStream(seriesUrl(ep.id, ext), ext, item.name + ' — ' + title);
      });
      seasonsBox.appendChild(row);
    });
  });
}

function renderAccount() {
  const u = S.user || {};
  const srv = S.server || {};
  const exp = u.exp_date ? new Date(Number(u.exp_date) * 1000) : null;
  const expStr = exp && !isNaN(exp.getTime())
    ? exp.toLocaleDateString('ar-EG', { year: 'numeric', month: 'long', day: 'numeric' })
    : (u.exp_date ? String(u.exp_date) : '—');

  const box = $('#content');
  box.innerHTML =
    '<div class="account-card">' +
      '<h3>حسابي على السيرفر</h3>' +
      '<div class="muted" dir="ltr">' + esc(S.base) + '</div>' +
      '<div class="kv">' +
        '<div class="k">اسم المستخدم</div><div class="v" dir="ltr">' + esc(u.username || S.creds.user) + '</div>' +
        '<div class="k">الحالة</div><div class="v">' + esc(u.status || '—') + '</div>' +
        '<div class="k">ينتهي في</div><div class="v">' + esc(expStr) + '</div>' +
        '<div class="k">أقصى اتصالات</div><div class="v">' + esc(u.max_connections != null ? u.max_connections : '—') + '</div>' +
        '<div class="k">اتصالات شغالة</div><div class="v">' + esc(u.active_cons != null ? u.active_cons : '—') + '</div>' +
        '<div class="k">سيرفر</div><div class="v" dir="ltr">' + esc(srv.url || '—') + (srv.port ? ':' + esc(srv.port) : '') + '</div>' +
        '<div class="k">تايم زون السيرفر</div><div class="v" dir="ltr">' + esc(srv.timezone || '—') + '</div>' +
      '</div>' +
      '<div class="divider"></div>' +
      '<div class="about-text">' +
        '<b>NAFEA TV</b> — مشغل IPTV مجاني بيدعم أي سيرفر Xtream Codes.<br>' +
        'الإصدار: <span dir="ltr">' + esc(S.info ? S.info.version : '1.0.0') + '</span><br>' +
        'بيانات الدخول بتتخزن على الجهاز ده بس، والتطبيق مش بيبعت حاجة لأي حد.' +
      '</div>' +
      '<div class="divider"></div>' +
      '<div class="actions" style="display:flex;gap:10px;flex-wrap:wrap">' +
        '<button class="btn ghost" id="btn-logout">تسجيل خروج</button>' +
        '<button class="btn ghost" id="btn-clear">مسح البيانات المحفوظة</button>' +
      '</div>' +
    '</div>';

  $('#btn-logout').addEventListener('click', async () => {
    await window.nafea.config.clear();
    location.reload();
  });
  $('#btn-clear').addEventListener('click', async () => {
    await window.nafea.config.clear();
    toast('تم مسح البيانات المحفوظة على الجهاز');
  });
}

/* ----------------------------- playback ----------------------------- */

function cleanupHls() {
  if (S.hls) {
    try { S.hls.destroy(); } catch (e) { /* ignore */ }
    S.hls = null;
  }
}

function panelMsg(text) {
  const m = $('#pp-msg');
  if (!m) return;
  if (text) { m.textContent = text; m.hidden = false; } else { m.hidden = true; }
}

function setPanelTitle(t) {
  const el = $('#pp-title');
  if (el) el.textContent = t || 'NAFEA TV';
}

/* H.265/HEVC and unusual containers cannot be decoded by the browser engine that
   ships inside the app, so those go to the embedded mpv surface instead. */
function panelRect() {
  const box = $('#pp-video');
  const r = box.getBoundingClientRect();
  return { x: r.x, y: r.y, w: r.width, h: r.height };
}

async function playStream(url, ext, title) {
  S.lastPlay = { url: url, ext: ext, title: title };
  S.tsTried = false;
  setPanelTitle(title || '');
  const v = $('#video');
  if (v) v.style.visibility = 'hidden';

  panelMsg('بيفتح القناة…');
  if (window.nafea && window.nafea.playMpv) {
    const r = await window.nafea.playMpv(url, title, S.settings, panelRect());
    if (r && r.ok) {
      S.mpvActive = true;
      setTimeout(() => { if (S.mpvActive) panelMsg(''); }, 2000);
      return;
    }
    panelMsg('محرك التشغيل مش موجود على الجهاز ده.');
    return;
  }
  playBuiltin(url, ext, title);
}

function playBuiltin(url, ext, title) {
  S.mpvActive = false;
  const v = $('#video');
  if (!v) return;
  v.style.visibility = '';
  cleanupHls();
  try { v.pause(); } catch (e) { /* ignore */ }
  v.removeAttribute('src');
  v.load();
  panelMsg('بيفتح…');

  const isHls = /\.m3u8(\?|$)/i.test(url) || ext === 'm3u8';
  let recovered = false;

  v.onloadeddata = () => panelMsg('');
  v.onplaying = () => panelMsg('');
  v.onerror = () => { if (!isHls) panelMsg('الصيغة دي مش مدعومة في المشغل الداخلي.'); };

  if (isHls && window.Hls && window.Hls.isSupported()) {
    const hls = new window.Hls({
      enableWorker: true,
      lowLatencyMode: false,
      maxBufferLength: 30,
      maxMaxBufferLength: 60,
      maxBufferSize: 60 * 1000 * 1000,
      backBufferLength: 30,
      capLevelToPlayerSize: true,
      manifestLoadingTimeOut: 15000,
      manifestLoadingMaxRetry: 2,
      fragLoadingMaxRetry: 4,
      appendErrorMaxRetry: 2
    });
    S.hls = hls;
    hls.on(window.Hls.Events.MANIFEST_PARSED, () => { v.play().catch(() => { /* ignore */ }); });
    hls.on(window.Hls.Events.ERROR, (_e, data) => {
      if (!data || !data.fatal) return;
      const d = String(data.details || '');
      if (!recovered && (d === 'bufferAppendError' || d === 'bufferStalledError')) {
        recovered = true;
        try { hls.recoverMediaError(); return; } catch (e) { /* fall through */ }
      }
      if (!recovered && (d === 'manifestLoadError' || d === 'levelLoadError')) {
        recovered = true;
        try { hls.startLoad(); return; } catch (e) { /* fall through */ }
      }
      panelMsg('القناة دي مش راضية تشتغل هنا. جرّب قناة تانية.');
    });
    hls.loadSource(url);
    hls.attachMedia(v);
  } else {
    v.src = url;
    v.play().catch(() => { /* ignore */ });
  }
}

function playLive(ch) {
  playStream(liveUrl(ch.id), 'm3u8', ch.name);
}

function stopPlayback() {
  cleanupHls();
  if (S.mpvActive && window.nafea && window.nafea.stopMpv) {
    try { window.nafea.stopMpv(); } catch (e) { /* ignore */ }
    S.mpvActive = false;
  }
  const v = $('#video');
  if (v) {
    try { v.pause(); } catch (e) { /* ignore */ }
    try { v.removeAttribute('src'); v.load(); } catch (e) { /* ignore */ }
  }
  panelMsg('▶ اختار قناة أو فيلم من القايمة');
  setPanelTitle('اختار قناة تشتغل هنا');
}

function toggleFullscreen() {
  const panel = $('#player-panel');
  if (!panel) return;
  panel.classList.toggle('fullscreen');
  const btn = $('#pp-fs');
  if (btn) btn.textContent = panel.classList.contains('fullscreen') ? '⛶' : '⛶';
  setTimeout(() => {
    if (S.mpvActive && window.nafea && window.nafea.moveMpv) {
      try { window.nafea.moveMpv(panelRect()); } catch (e) { /* ignore */ }
    }
  }, 350);
}

/* ----------------------------- playlists + settings ----------------------------- */

function persist() {
  return window.nafea.config.save({
    host: S.creds ? S.creds.host : '',
    user: S.creds ? S.creds.user : '',
    pass: S.creds ? S.creds.pass : '',
    remember: S.remember,
    playlists: S.playlists,
    activeId: S.activeId,
    settings: S.settings
  });
}

function playlistName(base, user) {
  let host = String(base || '').replace(/^https?:\/\//i, '');
  return host + (user ? ' — ' + user : '');
}

function savePlaylist(host, user, pass, name) {
  const base = normHost(host);
  const existing = S.playlists.find((p) => p.host === base && p.user === user);
  if (existing) {
    existing.pass = pass;
    if (name) existing.name = name;
    S.activeId = existing.id;
  } else {
    const id = 'pl' + Date.now().toString(36);
    S.playlists.push({ id: id, name: name || playlistName(base, user), host: base, user: user, pass: pass });
    S.activeId = id;
  }
}

function renderSavedPlaylists() {
  const box = $('#saved-playlists');
  if (!box) return;
  if (!S.playlists.length) { box.hidden = true; return; }
  box.hidden = false;
  box.innerHTML = '';
  const title = document.createElement('div');
  title.className = 'tiny';
  title.style.margin = '0 0 8px';
  title.textContent = 'السيرفرات المحفوظة — دوس على واحد للدخول';
  box.appendChild(title);

  S.playlists.forEach((p) => {
    const row = document.createElement('button');
    row.className = 'saved-item';
    row.type = 'button';
    row.innerHTML = '<span class="dot-live"></span><span class="nm">' + esc(p.name) + '</span>' +
      '<span class="hs" dir="ltr">' + esc(p.host.replace(/^https?:\/\//i, '')) + '</span>';
    row.addEventListener('click', () => {
      $('#in-host').value = p.host;
      $('#in-user').value = p.user;
      $('#in-pass').value = p.pass;
      doLogin(p.host, p.user, p.pass, true, false);
    });
    box.appendChild(row);
  });
}

function renderPlaylists() {
  const box = $('#content');
  box.innerHTML = '';
  const panel = document.createElement('div');
  panel.className = 'panel';
  panel.innerHTML = '<h3>السيرفرات</h3><div class="muted">ضيف أكتر من سيرفر Xtream، وسمّي كل واحد، وبدّل بينهم في أي وقت.</div>';
  box.appendChild(panel);

  S.playlists.forEach((p) => {
    const row = document.createElement('div');
    row.className = 'pl-row' + (p.id === S.activeId ? ' active' : '');
    row.innerHTML =
      '<div style="flex:1"><div class="pl-name">' + esc(p.name) + '</div>' +
      '<div class="pl-host" dir="ltr">' + esc(p.host.replace(/^https?:\/\//i, '')) + ' · ' + esc(p.user) + '</div></div>' +
      (p.id === S.activeId ? '<span class="pl-badge">شغال</span>' : '');

    const useBtn = document.createElement('button');
    useBtn.className = 'btn ghost';
    useBtn.textContent = p.id === S.activeId ? 'إعادة دخول' : 'تبديل';
    useBtn.addEventListener('click', () => {
      $('#in-host').value = p.host;
      $('#in-user').value = p.user;
      $('#in-pass').value = p.pass;
      doLogin(p.host, p.user, p.pass, true, false);
    });
    row.appendChild(useBtn);

    const delBtn = document.createElement('button');
    delBtn.className = 'btn ghost';
    delBtn.textContent = 'حذف';
    delBtn.addEventListener('click', async () => {
      S.playlists = S.playlists.filter((x) => x.id !== p.id);
      if (S.activeId === p.id) S.activeId = S.playlists.length ? S.playlists[0].id : null;
      await persist();
      renderPlaylists();
      toast('تم حذف السيرفر');
    });
    row.appendChild(delBtn);
    panel.appendChild(row);
  });

  const form = document.createElement('div');
  form.className = 'form-grid';
  form.innerHTML =
    '<input class="full" id="np-name" placeholder="اسم السيرفر (مثال: سيرفر البيت)">' +
    '<input class="full" id="np-host" dir="ltr" placeholder="http://server.com:8080">' +
    '<input id="np-user" dir="ltr" placeholder="username">' +
    '<input id="np-pass" dir="ltr" type="password" placeholder="password">';
  panel.appendChild(form);

  const addBtn = document.createElement('button');
  addBtn.className = 'btn primary';
  addBtn.style.marginTop = '12px';
  addBtn.style.width = '220px';
  addBtn.textContent = 'إضافة ودخول';
  addBtn.addEventListener('click', () => {
    const name = $('#np-name').value.trim();
    const host = $('#np-host').value.trim();
    const user = $('#np-user').value.trim();
    const pass = $('#np-pass').value;
    if (!host || !user || !pass) { toast('اكتب الهوست واليوزر والباسورد'); return; }
    const base = normHost(host);
    const existing = S.playlists.find((p) => p.host === base && p.user === user);
    if (existing) { existing.name = name || existing.name; existing.pass = pass; S.activeId = existing.id; }
    else S.playlists.push({ id: 'pl' + Date.now().toString(36), name: name || playlistName(base, user), host: base, user: user, pass: pass });
    $('#in-host').value = host; $('#in-user').value = user; $('#in-pass').value = pass;
    doLogin(host, user, pass, true, false);
  });
  panel.appendChild(addBtn);
}

function renderSettings() {
  const box = $('#content');
  box.innerHTML = '';
  const panel = document.createElement('div');
  panel.className = 'panel';
  const engineName = (S.info && S.info.mpv) ? 'مشغل mpv' : 'مشغل المتصفح';
  panel.innerHTML = '<h3>الإعدادات</h3><div class="muted">الإعدادات دي بتتحفظ على الجهاز وبتتطبق على ' + engineName + ' جوه التطبيق.</div>';
  box.appendChild(panel);

  const rows = [
    {
      key: 'hwdec', title: 'فك التشفير بالهاردوير',
      desc: 'يسيب المعالج يرتاح ويشغل 4K/8K أحسن. لو شفت تقطيع، جرّب إيقافه.',
      opts: [['auto', 'مفعّل'], ['off', 'موقوف']]
    },
    {
      key: 'buffer', title: 'حجم البافر',
      desc: 'أكبر = أثبت على النت البطيء، بس بياخد وقت أطول في البداية.',
      opts: [['small', 'صغير'], ['medium', 'متوسط'], ['large', 'كبير']]
    },
    {
      key: 'quality', title: 'الجودة المفضّلة',
      desc: 'تلقائي بيختار حسب سرعة النت، وأعلى جودة بيجبر أعلى بث متاح.',
      opts: [['auto', 'تلقائي'], ['max', 'أعلى جودة']]
    },
    {
      key: 'aspect', title: 'نسبة العرض',
      desc: 'تلقائي بيحترم نسبة القناة، وملء الشاشة بيتمدّد على مساحة النافذة.',
      opts: [['auto', 'تلقائي'], ['16:9', '16:9'], ['stretch', 'ملء الشاشة']]
    }
  ];

  rows.forEach((r) => {
    const row = document.createElement('div');
    row.className = 'setting-row';
    const label = document.createElement('div');
    label.className = 'st-label';
    label.innerHTML = '<div class="t">' + esc(r.title) + '</div><div class="d">' + esc(r.desc) + '</div>';
    row.appendChild(label);

    const seg = document.createElement('div');
    seg.className = 'seg';
    r.opts.forEach((opt) => {
      const b = document.createElement('button');
      b.textContent = opt[1];
      b.className = S.settings[r.key] === opt[0] ? 'on' : '';
      b.addEventListener('click', async () => {
        S.settings[r.key] = opt[0];
        Array.from(seg.children).forEach((c) => c.classList.remove('on'));
        b.classList.add('on');
        await persist();
        toast('تم الحفظ');
      });
      seg.appendChild(b);
    });
    row.appendChild(seg);
    panel.appendChild(row);
  });

  const diag = document.createElement('div');
  diag.className = 'setting-row';
  diag.innerHTML = '<div class="st-label"><div class="t">سجل التشخيص</div>' +
    '<div class="d">بيسجّل آخر القنوات، الصيغة المكتشفة، المشغل المستخدم، وأي خطأ من محرك التشغيل.</div></div>';
  const copyBtn = document.createElement('button');
  copyBtn.className = 'btn ghost';
  copyBtn.textContent = 'نسخ السجل';
  copyBtn.addEventListener('click', async () => {
    try {
      const txt = await window.nafea.diagGet();
      await navigator.clipboard.writeText(txt || '');
      toast('تم نسخ سجل التشخيص');
    } catch (e) { toast('مش قادر أنسخ السجل'); }
  });
  const openBtn = document.createElement('button');
  openBtn.className = 'btn ghost';
  openBtn.textContent = 'فتح المجلد';
  openBtn.addEventListener('click', () => window.nafea.diagOpen());
  const clearBtn = document.createElement('button');
  clearBtn.className = 'btn ghost';
  clearBtn.textContent = 'مسح';
  clearBtn.addEventListener('click', async () => { await window.nafea.diagClear(); toast('تم مسح السجل'); });
  const seg = document.createElement('div');
  seg.className = 'seg';
  seg.appendChild(copyBtn); seg.appendChild(openBtn); seg.appendChild(clearBtn);
  diag.appendChild(seg);
  panel.appendChild(diag);

  const note = document.createElement('div');
  note.className = 'about-text';
  note.style.marginTop = '14px';
  note.innerHTML = (S.info && S.info.mpv)
    ? 'المشغل: <b>mpv</b> — بيفك H.265/HEVC وMKV وTS وكل الصيغ جوه التطبيق نفسه، لحد 8K.'
    : 'المشغل: <b>المتصفح</b> — بيشغل HLS وHEVC جوه المتصفح. صيغة MKV مش مدعومة في سفاري، ولو قناة مشتغلتش هتلاقي السبب مكتوب على المشغل.';
  panel.appendChild(note);
}

/* ----------------------------- wiring ----------------------------- */

function boot() {
  const panel = $('#player-panel');
  const host = document.querySelector('.main-body');
  if (panel && host) host.appendChild(panel);
  $('#login-form').addEventListener('submit', (ev) => {
    ev.preventDefault();
    doLogin(
      $('#in-host').value,
      $('#in-user').value.trim(),
      $('#in-pass').value,
      $('#in-remember').checked,
      false
    );
  });

  $$('.nav-item').forEach((b) => {
    b.addEventListener('click', () => setView(b.dataset.view));
  });

  let searchTimer = null;
  $('#search').addEventListener('input', (ev) => {
    S.search = ev.target.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      if (S.view !== 'account') paintGrid();
    }, 140);
  });

  const fsBtn = $('#pp-fs');
  if (fsBtn) fsBtn.addEventListener('click', toggleFullscreen);
  const closeBtn = $('#pp-close');
  if (closeBtn) closeBtn.addEventListener('click', () => {
    const panel = $('#player-panel');
    if (panel && panel.classList.contains('fullscreen')) { panel.classList.remove('fullscreen'); }
    else stopPlayback();
  });

  if (window.nafea && window.nafea.onPlayerExit) {
    window.nafea.onPlayerExit((info) => {
      S.mpvActive = false;
      const v = $('#video');
      if (v) v.style.visibility = '';
      if (info && info.quick && info.code !== 0) {
        // Some panels serve live channels as raw MPEG-TS only. If the HLS URL
        // failed straight away, try the same channel as a .ts stream once.
        const looksNotFound = /(404|not found|unable to open|no such file)/i.test(String(info.error || info.raw || ''));
        if (looksNotFound && S.lastPlay && /\.m3u8(\?|$)/i.test(S.lastPlay.url) && !S.tsTried) {
          S.tsTried = true;
          const tsUrl = S.lastPlay.url.replace(/\.m3u8(\?|$)/i, '.ts$1');
          playStream(tsUrl, 'ts', S.lastPlay.title);
          return;
        }
        const err = (info.error || '').replace(/\s+/g, ' ').slice(0, 220);
        panelMsg('القناة دي مش راضية تشتغل.' + (err ? '\n' + err : '') + '\n(التفاصيل في سجل التشخيص من الإعدادات)');
      } else {
        panelMsg('خلص البث — اختار حاجة تانية');
      }
    });
  }

  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (S.mpvActive && window.nafea && window.nafea.moveMpv) {
        try { window.nafea.moveMpv(panelRect()); } catch (e) { /* ignore */ }
      }
    }, 220);
  });

  document.addEventListener('keydown', (ev) => {
    const panel = $('#player-panel');
    if (ev.key === 'Escape') {
      if (panel && panel.classList.contains('fullscreen')) panel.classList.remove('fullscreen');
    }
  });

  (async () => {
    try {
      S.info = await window.nafea.info();
      $('#app-ver').textContent = 'v' + S.info.version;
    } catch (e) { /* ignore */ }

    let cfg = null;
    try { cfg = await window.nafea.config.load(); } catch (e) { /* ignore */ }
    if (cfg) {
      if (Array.isArray(cfg.playlists)) S.playlists = cfg.playlists;
      if (cfg.settings && typeof cfg.settings === 'object') Object.assign(S.settings, cfg.settings);
      if (cfg.activeId) S.activeId = cfg.activeId;
      S.remember = cfg.remember !== false;
      renderSavedPlaylists();

      const active = S.playlists.find((p) => p.id === S.activeId) || S.playlists[0] || null;
      const host = (active && active.host) || cfg.host || '';
      const user = (active && active.user) || cfg.user || '';
      const pass = (active && active.pass) || cfg.pass || '';

      $('#in-host').value = host;
      $('#in-user').value = user;
      $('#in-pass').value = pass;
      $('#in-remember').checked = S.remember;

      if (S.remember && host && user && pass) {
        const ok = await doLogin(host, user, pass, true, true);
        if (!ok) loginError('البيانات المحفوظة مش شغالة — راجعها وادخل تاني');
      }
    }
  })();
}

document.addEventListener('DOMContentLoaded', boot);
