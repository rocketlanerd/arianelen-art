import { SUPABASE_URL, SUPABASE_KEY } from './config.js?v=20261221i';
import { $, el } from './util.js?v=20261221i';
import { initPlanner, loadPlanner, clearPlanner, setInstaStats } from './planner.js?v=20261221i';
import { initHealth, loadHealth, clearHealth } from './health.js?v=20261221i';
// supabase-js 2.120.1 (UMD-Build, lokal in assets/vendor/), stellt window.supabase bereit.
const { createClient } = window.supabase;

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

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

const fmtDate = (s) =>
  s ? new Date(s).toLocaleString('de-CH', { dateStyle: 'medium', timeStyle: 'short' }) : '–';

function showLogin(message = '') {
  dashView.hidden = true;
  loginView.hidden = false;
  $('login-msg').textContent = message;
}

const TABS = ['overview', 'mails', 'events', 'todos', 'health', 'insta'];

function showTab(name) {
  if (!TABS.includes(name)) name = 'overview';
  for (const b of document.querySelectorAll('.tabs [data-tab]')) {
    const active = b.dataset.tab === name;
    b.setAttribute('aria-selected', String(active));
    $('tab-' + b.dataset.tab).hidden = !active;
  }
  // Reiter in der Adresse merken, damit er beim Neuladen erhalten bleibt
  if (location.hash.slice(1) !== name) history.replaceState(null, '', name === 'overview' ? location.pathname : '#' + name);
}
// Reiter und Kacheln (data-goto) wechseln den Bereich
document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-tab], [data-goto]');
  if (!t) return;
  showTab(t.dataset.tab || t.dataset.goto);
  if (t.dataset.goto) window.scrollTo({ top: 0 });
});
window.addEventListener('hashchange', () => showTab(location.hash.slice(1)));

async function showDashboard() {
  loginView.hidden = true;
  dashView.hidden = false;
  $('today').textContent = new Date().toLocaleDateString('de-CH', { weekday: 'long', day: 'numeric', month: 'long' });
  // Nach dem Verbinden bei Google zurück in den Reiter, von dem man kam
  const back = sessionStorage.getItem('return-tab');
  sessionStorage.removeItem('return-tab');
  showTab(back || location.hash.slice(1));
  loadPlanner();
  loadHealth();
  loadPosts();
}

async function loadPosts() {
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
  setInstaStats(posts);
  renderStats();
  renderFilters();
  const visible = filter === 'all' ? posts : posts.filter((p) => p.status === filter);
  $('posts').replaceChildren(...visible.map(card));
  $('empty').hidden = visible.length > 0;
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
  clearPlanner();
  clearHealth();
  showLogin();
});

// Family Link hat keine Schnittstelle: Die Kachel öffnet am Android-Handy die App, sonst die Webseite
if (/Android/i.test(navigator.userAgent)) {
  $('tile-family').href = 'intent:#Intent;action=android.intent.action.MAIN;category=android.intent.category.LAUNCHER;'
    + 'package=com.google.android.apps.kids.familylink;S.browser_fallback_url=' + encodeURIComponent('https://familylink.google.com/') + ';end';
  $('tile-family').removeAttribute('target');
}

initPlanner(supabase);
initHealth(supabase);

const { data: { session } } = await supabase.auth.getSession();
if (session) showDashboard();
else showLogin();
