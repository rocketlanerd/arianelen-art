import { SUPABASE_URL, SUPABASE_KEY } from './config.js';
// supabase-js 2.120.1 (UMD-Build, lokal in assets/vendor/), stellt window.supabase bereit.
const { createClient } = window.supabase;

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

const $ = (id) => document.getElementById(id);
const loginView = $('login-view');
const dashView = $('dash-view');

const STATUS = {
  published: 'Veröffentlicht',
  ready: 'Bereit',
  draft: 'Entwurf',
  failed: 'Fehlgeschlagen',
  rejected: 'Verworfen',
};
const SERIES = { witz: 'Witz', heldin: 'Heldin', tipp: 'Tipp', fakt: 'Fakt' };
const TYPE = { CAROUSEL: 'Karussell', IMAGE: 'Bild', REELS: 'Reel', STORIES: 'Story' };

let posts = [];
let filter = 'all';

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null) continue;
    if (k === 'class') node.className = v;
    else node.setAttribute(k, v);
  }
  for (const c of children) {
    if (c == null || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

const fmtDate = (s) =>
  s ? new Date(s).toLocaleString('de-CH', { dateStyle: 'medium', timeStyle: 'short' }) : '–';

function showLogin(message = '') {
  dashView.hidden = true;
  loginView.hidden = false;
  $('login-msg').textContent = message;
}

async function showDashboard() {
  loginView.hidden = true;
  dashView.hidden = false;
  const { data, error } = await supabase
    .from('posts')
    .select('id, created_at, published_at, series, status, topic, caption, hashtags, image_urls, video_url, media_type, quality_score, error')
    .order('created_at', { ascending: false });
  if (error) {
    posts = [];
    $('empty').textContent = 'Die Posts konnten nicht geladen werden: ' + error.message;
  } else {
    posts = data;
    $('empty').textContent = posts.length
      ? 'Keine Posts für diesen Filter.'
      : 'Keine Posts sichtbar. Ist dein Konto für das Dashboard freigeschaltet?';
  }
  render();
}

function renderStats() {
  const count = (s) => posts.filter((p) => p.status === s).length;
  const items = [
    ['Gesamt', posts.length],
    ['Veröffentlicht', count('published')],
    ['In Arbeit', count('draft') + count('ready')],
    ['Fehlgeschlagen', count('failed')],
  ];
  $('stats').replaceChildren(...items.map(([label, n]) => el('div', { class: 'stat' }, el('b', {}, n), el('span', {}, label))));
}

function renderFilters() {
  const options = [['all', 'Alle'], ...Object.entries(STATUS).filter(([k]) => posts.some((p) => p.status === k))];
  $('filters').replaceChildren(
    ...options.map(([key, label]) => {
      const b = el('button', { class: 'chip', type: 'button', 'aria-pressed': String(filter === key) }, label);
      b.addEventListener('click', () => { filter = key; render(); });
      return b;
    }),
  );
}

function media(p) {
  if (p.video_url) {
    return el('video', { src: p.video_url, controls: '', preload: 'metadata', playsinline: '' });
  }
  const img = p.image_urls && p.image_urls[0];
  if (img) return el('img', { src: img, alt: p.topic || 'Post', loading: 'lazy' });
  return 'Keine Vorschau';
}

function card(p) {
  const tags = (p.hashtags || []).map((t) => (t.startsWith('#') ? t : '#' + t)).join(' ');
  const caption = [p.caption, tags].filter(Boolean).join('\n\n');
  const slides = p.image_urls && p.image_urls.length > 1 ? `${p.image_urls.length} Bilder` : null;
  return el('article', { class: 'post' },
    el('div', { class: 'media' }, media(p)),
    el('div', { class: 'body' },
      el('div', { class: 'meta' },
        el('span', { class: 'badge ' + p.status }, STATUS[p.status] || p.status),
        el('span', {}, SERIES[p.series] || p.series),
        el('span', {}, '·'),
        el('span', {}, TYPE[p.media_type] || p.media_type),
        slides && el('span', {}, '· ' + slides),
        p.quality_score != null && el('span', {}, `· Qualität ${p.quality_score}/10`),
      ),
      el('h2', {}, p.topic || 'Ohne Thema'),
      el('div', { class: 'meta' },
        p.published_at ? `Veröffentlicht ${fmtDate(p.published_at)}` : `Erstellt ${fmtDate(p.created_at)}`),
      p.error && el('p', { class: 'error' }, p.error),
      caption && el('details', {}, el('summary', {}, 'Text anzeigen'), el('p', {}, caption)),
    ),
  );
}

function render() {
  renderStats();
  renderFilters();
  const visible = filter === 'all' ? posts : posts.filter((p) => p.status === filter);
  $('posts').replaceChildren(...visible.map(card));
  $('empty').hidden = visible.length > 0;
}

// ---------- Reiter ----------
let love42Loaded = false;
function selectTab(name) {
  document.querySelectorAll('.tab').forEach((t) => t.setAttribute('aria-selected', String(t.dataset.tab === name)));
  $('tab-insta').hidden = name !== 'insta';
  $('tab-love42').hidden = name !== 'love42';
  if (name === 'love42' && !love42Loaded) loadLove42();
}
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => selectTab(t.dataset.tab)));

// ---------- Love42 ----------
let tasks = [];
const KIND = { pflicht: null, empfohlen: 'empfohlen', optional: 'optional' };

async function loadLove42() {
  const { data, error } = await supabase
    .from('love42_tasks')
    .select('id, phase, phase_name, sort, title, kind, done')
    .order('phase')
    .order('sort');
  if (error) {
    $('l42-empty').textContent = 'Der Fortschritt konnte nicht geladen werden: ' + error.message;
    $('l42-empty').hidden = false;
    return;
  }
  love42Loaded = true;
  tasks = data;
  renderLove42();
}

function renderLove42() {
  const required = tasks.filter((t) => t.kind === 'pflicht');
  const doneReq = required.filter((t) => t.done).length;
  const pct = required.length ? Math.round((doneReq / required.length) * 100) : 0;
  $('l42-percent').textContent = pct + ' %';
  $('l42-count').textContent = `${doneReq} von ${required.length} Pflichtschritten erledigt`;
  $('l42-bar').style.width = pct + '%';
  document.querySelector('#tab-love42 .progress').setAttribute('aria-valuenow', String(pct));

  const phases = [...new Set(tasks.map((t) => t.phase))];
  $('l42-phases').replaceChildren(...phases.map((ph) => {
    const items = tasks.filter((t) => t.phase === ph);
    const done = items.filter((t) => t.done).length;
    return el('section', { class: 'phase' },
      el('h2', {}, `Phase ${ph}: ${items[0].phase_name}`, el('span', {}, `${done}/${items.length}`)),
      ...items.map(taskRow),
    );
  }));
  $('l42-empty').hidden = tasks.length > 0;
  $('l42-empty').textContent = 'Noch keine Schritte vorhanden.';
}

function taskRow(t) {
  const box = el('input', { type: 'checkbox' });
  box.checked = t.done;
  box.addEventListener('change', () => toggleTask(t, box));
  return el('label', { class: 'task' + (t.done ? ' done' : '') },
    box,
    el('span', { class: 't' }, t.title),
    KIND[t.kind] && el('span', { class: 'kind' }, KIND[t.kind]),
  );
}

async function toggleTask(t, box) {
  const done = box.checked;
  box.disabled = true;
  const { error } = await supabase
    .from('love42_tasks')
    .update({ done, done_at: done ? new Date().toISOString() : null })
    .eq('id', t.id);
  box.disabled = false;
  if (error) {
    box.checked = !done;
    alert('Speichern fehlgeschlagen: ' + error.message);
    return;
  }
  t.done = done;
  renderLove42();
}

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const button = form.querySelector('button');
  button.disabled = true;
  $('login-msg').textContent = '';
  const { error } = await supabase.auth.signInWithPassword({
    email: form.email.value.trim(),
    password: form.password.value,
  });
  button.disabled = false;
  if (error) {
    $('login-msg').textContent = 'Anmeldung fehlgeschlagen. Bitte E-Mail und Passwort prüfen.';
    return;
  }
  form.password.value = '';
  showDashboard();
});

$('logout').addEventListener('click', async () => {
  await supabase.auth.signOut();
  posts = [];
  tasks = [];
  love42Loaded = false;
  selectTab('insta');
  showLogin();
});

const { data: { session } } = await supabase.auth.getSession();
if (session) showDashboard();
else showLogin();
