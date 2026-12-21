// Persönliches Dashboard: Kacheln, Mails (Gmail + Outlook, nach Konto), Termine (Google/Outlook-Kalender + eigene) und Todos.
import { $, el, isoDay } from './util.js?v=20261221i';

let sb = null;
let todos = [];
let events = [];
let gEvents = [];
let mails = [];
// Konten aller Anbieter; jedes Konto/jede Mail/jeder Termin trägt provider = 'google' | 'outlook'
const PROVIDERS = ['google', 'outlook'];
const PROVIDER_NAME = { google: 'Google', outlook: 'Outlook' };
const emptyState = () => ({ accounts: [], configured: { google: true, outlook: false }, error: null, loading: false });
let google = emptyState();
let mailFilter = localStorage.getItem('mail-filter') === 'reply' ? 'reply' : 'all';
let todoList = 'Alle'; // 'Alle' oder Listen-Schlüssel (l:Name bzw. g:Konto:ListenID)
// Google Tasks aller Konten mit Tasks-Freigabe
let gTasks = { lists: [], tasks: [], errors: [], loadedAt: 0, loading: false };
const TASKS_REFRESH_MS = 5 * 60_000;
let refreshTimer = null;

const connected = () => google.accounts.length > 0;
const DAY_MS = 86400000;
const RANGE_DAYS = 30;
const REFRESH_MS = 60_000; // jede Minute nach neuen Mails schauen
let knownMailIds = null; // für Benachrichtigungen bei neuen Mails
const NEXT_EVENTS = 3; // so viele Termine auf der Übersicht
const OVERVIEW_TODOS = 10; // so viele Todos auf der Übersicht
const ACCOUNT_COLORS = 6; // acc-0 … acc-5 in style.css

// replaceChildren würde null als Text "null" einfügen
const fill = (node, ...kids) => node.replaceChildren(...kids.flat().filter((k) => k != null && k !== false));
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const accKey = (provider, email) => (provider || 'google') + '|' + email;
const accClass = (email, provider) => {
  const i = google.accounts.findIndex((a) => a.email === email && (!provider || a.provider === provider));
  return i < 0 ? 'acc-local' : 'acc-' + (i % ACCOUNT_COLORS);
};

const fmtTime = (d) => d.toLocaleTimeString('de-CH', { hour: '2-digit', minute: '2-digit' });
function startOfToday() { const d = new Date(); d.setHours(0, 0, 0, 0); return d; }
function dayLabel(d) {
  const day = new Date(d); day.setHours(0, 0, 0, 0);
  const diff = Math.round((day - startOfToday()) / DAY_MS);
  if (diff === 0) return 'Heute';
  if (diff === 1) return 'Morgen';
  return day.toLocaleDateString('de-CH', { weekday: 'long', day: 'numeric', month: 'long' });
}
// "Heute", "Morgen" oder z. B. "Mi, 23. Dez."
function shortDay(d) {
  const day = new Date(d); day.setHours(0, 0, 0, 0);
  const diff = Math.round((day - startOfToday()) / DAY_MS);
  if (diff === 0) return 'Heute';
  if (diff === 1) return 'Morgen';
  return day.toLocaleDateString('de-CH', { weekday: 'short', day: 'numeric', month: 'short' });
}
function relDate(s) {
  const d = new Date(s);
  if (d >= startOfToday()) return fmtTime(d);
  return d.toLocaleDateString('de-CH', { day: 'numeric', month: 'short' });
}

async function call(provider, action, payload = {}) {
  const { data, error } = await sb.functions.invoke(provider, { body: { action, ...payload } });
  if (error) {
    let msg = error.message;
    try { const j = await error.context.json(); msg = j.error || msg; } catch { /* keine JSON-Antwort */ }
    throw new Error(msg);
  }
  return data;
}
const google_ = (action, payload) => call('google', action, payload);

// ---------- Laden ----------

export function initPlanner(client) {
  sb = client;
  $('todo-form').addEventListener('submit', addTodo);
  $('event-form').addEventListener('submit', addEvent);
  $('event-allday').addEventListener('change', (e) => {
    $('event-time').disabled = $('event-end').disabled = e.target.checked;
  });
  $('event-date').value = isoDay(new Date());
  $('mail-refresh').addEventListener('click', () => loadGoogle());
  for (const b of document.querySelectorAll('#mail-filter [data-filter]')) {
    b.addEventListener('click', () => {
      mailFilter = b.dataset.filter;
      localStorage.setItem('mail-filter', mailFilter);
      renderMails();
    });
  }
  $('mail-dialog-close').addEventListener('click', () => $('mail-dialog').close());
  $('mail-dialog').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });
  $('mail-dialog-trash').addEventListener('click', () => mailAction('mail-trash'));
  $('mail-dialog-archive').addEventListener('click', () => mailAction('mail-archive'));
  initPush();
}

export async function loadPlanner() {
  const params = new URLSearchParams(location.search);
  for (const p of PROVIDERS) {
    if (!params.has(p)) continue;
    const status = params.get(p);
    history.replaceState(null, '', location.pathname + location.hash);
    if (status !== 'ok') google.error = `Die Verbindung mit ${PROVIDER_NAME[p]} hat nicht geklappt (${status}).`;
  }
  clearInterval(refreshTimer);
  refreshTimer = setInterval(() => {
    if (connected()) loadGoogle();
  }, REFRESH_MS);
  await Promise.all([loadTodos(), loadEvents(), loadGoogle()]);
}

export function clearPlanner() {
  clearInterval(refreshTimer);
  todos = []; events = []; gEvents = []; mails = [];
  gTasks = { lists: [], tasks: [], errors: [], loadedAt: 0, loading: false };
  knownMailIds = null;
  google = emptyState();
}

async function loadTodos() {
  const { data, error } = await sb.from('todos').select('*')
    .order('done').order('due_date', { nullsFirst: false }).order('created_at');
  todos = error ? [] : data;
  $('todo-error').textContent = error ? 'Todos konnten nicht geladen werden: ' + error.message : '';
  renderTodos();
}

async function loadEvents() {
  const from = startOfToday();
  const to = new Date(from.getTime() + RANGE_DAYS * DAY_MS);
  const { data, error } = await sb.from('events').select('*')
    .gte('starts_at', from.toISOString()).lt('starts_at', to.toISOString()).order('starts_at');
  events = error ? [] : data;
  $('event-error').textContent = error ? 'Termine konnten nicht geladen werden: ' + error.message : '';
  renderEvents();
}

async function loadGoogle() {
  if (!sb) return;
  google.loading = true;
  renderMails();
  const from = startOfToday();
  const to = new Date(from.getTime() + RANGE_DAYS * DAY_MS);
  const errs = google.error && !connected() ? [google.error] : [];
  const results = await Promise.all(PROVIDERS.map(async (p) => {
    try {
      const status = await call(p, 'status');
      const accounts = status.accounts.map((a) => ({ ...a, provider: p }));
      if (!accounts.length) return { p, configured: status.configured, accounts, mails: [], events: [] };
      const [m, c] = await Promise.all([
        call(p, 'mails'),
        call(p, 'events', { from: from.toISOString(), to: to.toISOString() }),
      ]);
      errs.push(...(m.errors || []), ...(c.errors || []));
      return {
        p, configured: status.configured, accounts,
        mails: (m.mails || []).map((x) => ({ ...x, provider: p })),
        events: (c.events || []).map((x) => ({ ...x, provider: p })),
      };
    } catch (e) {
      // Bei einem Fehler die bisherigen Daten dieses Anbieters behalten
      if (p === 'google' || google.accounts.some((a) => a.provider === p)) errs.push(e.message);
      return {
        p, configured: google.configured[p], accounts: google.accounts.filter((a) => a.provider === p),
        mails: mails.filter((x) => x.provider === p), events: gEvents.filter((x) => x.provider === p),
      };
    }
  }));
  google.configured = Object.fromEntries(results.map((r) => [r.p, r.configured]));
  google.accounts = results.flatMap((r) => r.accounts);
  mails = results.flatMap((r) => r.mails).sort((a, b) => b.date.localeCompare(a.date));
  gEvents = results.flatMap((r) => r.events);
  notifyNewMails(mails);
  google.error = errs.length ? errs.join(' ') : null;
  google.loading = false;
  renderMails();
  renderEvents();
  if (Date.now() - gTasks.loadedAt > TASKS_REFRESH_MS) loadTasks();
  else renderTodos();
}

// ---------- Übersicht (Kacheln + Heute) ----------

function setTile(kind, n, sub) {
  $(`tile-${kind}-n`).textContent = n;
  $(`tile-${kind}-sub`).textContent = sub;
}

function allEvents() {
  const list = [
    ...gEvents.map((e) => ({ ...e, source: 'google' })),
    ...events.map((e) => ({ ...e, source: 'local' })),
  ].map((e) => ({ ...e, start: e.starts_at.length === 10 ? new Date(e.starts_at + 'T00:00') : new Date(e.starts_at) }))
    .sort((a, b) => a.start - b.start);
  // Gleiche Termine (z. B. geteilte Kalender in mehreren Konten) nur einmal zeigen
  const byKey = new Map();
  const out = [];
  for (const e of list) {
    const key = [e.title.trim().toLowerCase(), e.start.getTime(), e.all_day ? 'd' : 't'].join('|');
    const seen = byKey.get(key);
    if (seen) {
      if (e.account && !seen.accounts.some((a) => a.email === e.account && a.provider === e.provider)) {
        seen.accounts.push({ email: e.account, provider: e.provider });
      }
      if (!seen.location && e.location) seen.location = e.location;
      if (seen.source === 'google' && e.source === 'local') seen.localId = e.id;
      continue;
    }
    const item = { ...e, accounts: e.account ? [{ email: e.account, provider: e.provider }] : [] };
    byKey.set(key, item);
    out.push(item);
  }
  return out;
}

function renderOverview() {
  // Mails
  if (!connected()) {
    setTile('mail', '–', 'Noch kein Konto verbunden');
  } else {
    const unread = mails.filter((m) => m.unread).length;
    const toAnswer = mails.filter(needsReply).length;
    setTile('mail', unread, plural(toAnswer, 'Mail wartet auf Antwort', 'Mails warten auf Antwort'));
  }
  const unreadAll = mails.filter((m) => m.unread).length;
  $('tab-count-mails').textContent = unreadAll ? String(unreadAll) : '';

  // Termine heute
  const todayKey = isoDay(new Date());
  const today = allEvents().filter((e) => isoDay(e.start) === todayKey);
  const now = new Date();
  const next = today.find((e) => !e.all_day && e.start >= now);
  setTile('event', today.length,
    next ? `Nächster: ${fmtTime(next.start)} ${next.title}` : today.length ? 'Keine weiteren heute' : 'Freier Tag');

  // Todos (Dashboard + Google Tasks)
  const open = allTodos().filter((t) => !t.done);
  const overdue = open.filter((t) => t.due_date && t.due_date < todayKey).length;
  const dueToday = open.filter((t) => t.due_date === todayKey).length;
  setTile('todo', open.length,
    overdue ? `${overdue} überfällig` : dueToday ? `${dueToday} heute fällig` : open.length ? 'Nichts dringend' : 'Alles erledigt');
  document.querySelector('.tile-todo').classList.toggle('alert', overdue > 0);
  $('tab-count-todos').textContent = open.length ? String(open.length) : '';

  // Heute-Block
  // Die nächsten drei Termine, die noch nicht vorbei sind (auch an späteren Tagen)
  const upcoming = allEvents().filter((e) => {
    const end = e.all_day ? new Date(e.start.getTime() + DAY_MS) : e.ends_at ? new Date(e.ends_at) : e.start;
    return end > now;
  }).slice(0, NEXT_EVENTS);
  fill($('today-events'), upcoming.length
    ? el('ul', { class: 'list' }, upcoming.map((e) => eventItem(e, true)))
    : el('p', { class: 'muted' }, `Keine Termine in den nächsten ${RANGE_DAYS} Tagen.`));
  // Alle offenen Todos: Fällige zuerst (nach Datum), dann die ohne Datum
  const sorted = [...open].sort((a, b) => (a.due_date || '9999').localeCompare(b.due_date || '9999'));
  const shown = sorted.slice(0, OVERVIEW_TODOS);
  const more = sorted.length - shown.length;
  fill($('today-todos'), shown.length
    ? [el('ul', { class: 'list' }, shown.map((t) => todoItem(t, true))),
      more > 0 && el('button', { type: 'button', class: 'linkish', 'data-goto': 'todos' }, `+ ${more} weitere`)]
    : el('p', { class: 'muted' }, 'Alles erledigt. 🎉'));
}

export function setInstaStats(posts) {
  const published = posts.filter((p) => p.status === 'published');
  const pending = posts.filter((p) => p.status === 'draft' || p.status === 'ready').length;
  const failed = posts.filter((p) => p.status === 'failed').length;
  const last = published.map((p) => p.published_at).filter(Boolean).sort().pop();
  setTile('insta', published.length,
    failed ? `${failed} fehlgeschlagen` : pending ? `${pending} in Arbeit`
      : last ? 'Zuletzt ' + new Date(last).toLocaleDateString('de-CH', { day: 'numeric', month: 'short' }) : 'veröffentlicht');
  document.querySelector('.tile-insta').classList.toggle('alert', failed > 0);
}

// ---------- Mails (nach Konto) ----------

function connectButton(provider, label) {
  const name = PROVIDER_NAME[provider];
  const has = google.accounts.some((a) => a.provider === provider);
  const btn = el('button', { class: connected() ? 'btn ghost small' : 'btn', type: 'button' },
    label || (has ? `+ Weiteres ${name}-Konto` : connected() ? `+ ${name}-Konto verbinden` : `Mit ${name} verbinden`));
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      const { url } = await call(provider, 'auth-url');
      location.href = url;
    } catch (e) {
      btn.disabled = false;
      google.error = e.message;
      renderMails();
    }
  });
  return btn;
}

const connectButtons = () => PROVIDERS.filter((p) => google.configured[p]).map((p) => connectButton(p));

// Ältere Funktions-Versionen schicken kein reply-Feld: dann galt alles als "zu beantworten"
const needsReply = (m) => m.reply !== false;
const visibleMails = () => (mailFilter === 'reply' ? mails.filter(needsReply) : mails);

function mailItem(m) {
  const tags = [m.answered && 'beantwortet', m.category].filter(Boolean);
  return el('li', { class: 'mail' + (m.unread ? ' unread' : '') + (needsReply(m) ? '' : ' quiet') },
    el('a', { href: m.link, target: '_blank', rel: 'noopener', onclick: (e) => { e.preventDefault(); openMail(m); } },
      el('div', { class: 'row' }, el('b', {}, m.from),
        tags.length ? el('span', { class: 'mtags' }, tags.map((t) => el('small', { class: 'tag' }, t))) : null,
        el('time', { datetime: m.date }, relDate(m.date))),
      el('div', { class: 'subject' }, m.subject || '(ohne Betreff)'),
      el('div', { class: 'snippet' }, m.snippet),
    ),
    canTrash(m) && el('button', {
      class: 'icon trash', type: 'button', title: 'Löschen (in den Papierkorb)', 'aria-label': 'Mail löschen',
      onclick: (e) => trashFromList(m, e.currentTarget),
    }, trashIcon()),
  );
}

const canTrash = (m) => google.accounts.find((a) => a.email === m.account && a.provider === m.provider)?.can_modify !== false;

function trashIcon() {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', 'M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3');
  svg.append(path);
  return svg;
}

// Direkt aus der Liste löschen (landet im Papierkorb von Gmail bzw. Outlook)
async function trashFromList(m, btn) {
  btn.disabled = true;
  const li = btn.closest('li');
  li.classList.add('removing');
  try {
    await call(m.provider, 'mail-trash', { account: m.account, id: m.id });
    mails = mails.filter((x) => x !== m);
    renderMails();
  } catch (e) {
    li.classList.remove('removing');
    btn.disabled = false;
    google.error = 'Löschen fehlgeschlagen: ' + e.message;
    renderMails();
  }
}

function renderMails() {
  const box = $('mail-list');
  $('mail-refresh').hidden = !connected();
  $('mail-refresh').disabled = google.loading;
  $('mail-refresh').textContent = google.loading ? 'Lädt …' : 'Neu laden';
  renderAccountSelect();
  renderOverview();

  if (!PROVIDERS.some((p) => google.configured[p])) {
    fill(box, el('p', { class: 'muted' }, 'Mail ist noch nicht eingerichtet.'));
    fill($('mail-foot'));
    return;
  }
  if (!connected()) {
    fill(box, el('article', { class: 'panel accent-mail' },
      el('p', { class: 'muted' }, google.loading ? 'Lade …'
        : 'Verbinde ein Mail-Konto, um unbeantwortete Mails und deine Kalendertermine hier zu sehen.'),
      !google.loading && el('div', { class: 'row' }, connectButtons())));
    fill($('mail-foot'), google.error && el('p', { class: 'error' }, google.error));
    return;
  }

  for (const b of document.querySelectorAll('#mail-filter [data-filter]')) b.setAttribute('aria-pressed', String(b.dataset.filter === mailFilter));
  $('mail-title').textContent = mailFilter === 'reply' ? 'Mails zu beantworten' : 'Alle Mails';
  fill(box, google.accounts.map((a) => {
    const list = visibleMails().filter((m) => m.account === a.email && m.provider === a.provider);
    const unread = list.filter((m) => m.unread).length;
    return el('article', { class: 'panel account ' + accClass(a.email, a.provider) },
      el('header', {},
        el('h2', {}, el('span', { class: 'dot' }), el('span', { class: 'addr' }, a.email),
          a.provider === 'outlook' && el('small', { class: 'prov' }, 'Outlook')),
        el('span', { class: 'count' }, list.length)),
      unread ? el('small', { class: 'muted' }, plural(unread, 'ungelesen', 'ungelesen')) : null,
      a.can_modify === false && el('div', { class: 'notice' },
        el('span', {}, 'Neu verbinden, um Mails hier zu löschen und zu archivieren.'),
        connectButton(a.provider, 'Neu verbinden')),
      list.length ? el('ul', { class: 'list' }, list.map(mailItem))
        : el('p', { class: 'muted' }, google.loading ? 'Lade …' : mailFilter === 'reply' ? 'Alles beantwortet. 🎉' : 'Keine Mails im Posteingang.'),
      el('button', {
        class: 'linkish quiet', type: 'button', onclick: () => disconnectAccount(a),
      }, 'Konto trennen'),
    );
  }));
  fill($('mail-foot'),
    google.error && el('p', { class: 'error' }, google.error),
    el('div', { class: 'foot' }, notifyBox(), el('div', { class: 'row' }, connectButtons()),
      el('small', { class: 'muted' }, mailFilter === 'reply' ? 'Gezeigt werden Unterhaltungen der letzten 30 Tage, bei denen die letzte Mail nicht von dir ist. Werbung, Newsletter und no-reply-Absender sind ausgeblendet.' : 'Gezeigt werden alle Unterhaltungen im Posteingang der letzten 30 Tage (höchstens 50 pro Konto). Graue Einträge brauchen keine Antwort.')),
  );
}

// ---------- Benachrichtigungen ----------
// Bevorzugt Web-Push (kommt auch bei geschlossenem Dashboard, z. B. aufs Handy).
// Ohne Push-Unterstützung: Benachrichtigung nur solange der Tab offen ist.

const canNotify = () => 'Notification' in window;
const canPush = () => 'serviceWorker' in navigator && 'PushManager' in window && canNotify();
let pushSub = null;

async function swRegistration() {
  return navigator.serviceWorker.register('sw.js', { scope: './' });
}

async function initPush() {
  if (!canPush()) return;
  try {
    const reg = await swRegistration();
    pushSub = await reg.pushManager.getSubscription();
  } catch { pushSub = null; }
  renderMails();
}

function b64ToBytes(b64) {
  const s = atob(b64.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((b64.length + 3) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

async function enablePush() {
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('Benachrichtigungen sind im Browser blockiert. Erlaube sie in den Website-Einstellungen.');
  const reg = await swRegistration();
  await navigator.serviceWorker.ready;
  const { key } = await google_('push-key');
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(key) });
  const j = sub.toJSON();
  const { error } = await sb.from('push_subscriptions').insert({
    endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth, user_agent: navigator.userAgent.slice(0, 200),
  });
  if (error && error.code !== '23505') throw new Error(error.message);
  pushSub = sub;
}

async function disablePush() {
  if (!pushSub) return;
  const endpoint = pushSub.endpoint;
  await pushSub.unsubscribe().catch(() => {});
  await sb.from('push_subscriptions').delete().eq('endpoint', endpoint);
  pushSub = null;
}

function notifyNewMails(list) {
  const ids = new Set(list.map((m) => m.id));
  // Mit Push kommt die Meldung schon vom Server, sonst doppelt
  if (knownMailIds && !pushSub && canNotify() && Notification.permission === 'granted') {
    const fresh = list.filter((m) => m.unread && needsReply(m) && !knownMailIds.has(m.id));
    if (fresh.length === 1) {
      const m = fresh[0];
      const n = new Notification(m.from, { body: `${m.subject || '(ohne Betreff)'}\n${m.snippet}`, tag: 'mail-' + m.id });
      n.onclick = () => { window.focus(); location.hash = 'mails'; openMail(m); n.close(); };
    } else if (fresh.length > 1) {
      const n = new Notification(`${fresh.length} neue Mails`, { body: fresh.map((m) => m.from).join(', '), tag: 'mails' });
      n.onclick = () => { window.focus(); location.hash = 'mails'; n.close(); };
    }
  }
  knownMailIds = ids;
}

function notifyBox() {
  if (!canNotify()) return null;
  const msg = el('small', { class: 'error' });
  const run = (btn, fn) => async () => {
    btn.disabled = true; msg.textContent = '';
    try { await fn(); renderMails(); } catch (e) { msg.textContent = e.message; btn.disabled = false; }
  };
  if (pushSub) {
    const test = el('button', { class: 'btn ghost small', type: 'button' }, 'Test senden');
    test.addEventListener('click', run(test, async () => {
      const { sent } = await google_('push-test');
      if (!sent) throw new Error('Es ist kein aktives Gerät gespeichert. Bitte aus- und wieder einschalten.');
    }));
    const off = el('button', { class: 'linkish quiet', type: 'button' }, 'ausschalten');
    off.addEventListener('click', run(off, disablePush));
    return el('div', { class: 'notify on' },
      el('span', {}, '🔔 Benachrichtigungen auf diesem Gerät sind aktiv. Neue Mails werden alle 2 Minuten geprüft.'),
      el('div', { class: 'row' }, test, off), msg);
  }
  if (canPush()) {
    const btn = el('button', { class: 'btn small', type: 'button' }, '🔔 Benachrichtigungen auf diesem Gerät einschalten');
    btn.addEventListener('click', run(btn, enablePush));
    return el('div', { class: 'notify' }, btn,
      el('small', { class: 'muted' }, 'Funktioniert auch, wenn das Dashboard geschlossen ist. Am Handy: zuerst im Browser-Menü „Zum Startbildschirm hinzufügen“.'), msg);
  }
  if (Notification.permission === 'default') {
    const btn = el('button', { class: 'btn ghost small', type: 'button' }, '🔔 Benachrichtigungen bei neuen Mails');
    btn.addEventListener('click', run(btn, () => Notification.requestPermission()));
    return btn;
  }
  return null;
}

// ---------- Mail-Ansicht ----------

let openThread = null;

async function openMail(m) {
  openThread = m;
  const dlg = $('mail-dialog');
  dlg.className = accClass(m.account, m.provider);
  $('mail-dialog-account').textContent = m.account;
  $('mail-dialog-title').textContent = m.subject || '(ohne Betreff)';
  $('mail-dialog-open').href = m.link;
  $('mail-dialog-open').textContent = m.provider === 'outlook' ? 'In Outlook antworten' : 'In Gmail antworten';
  $('mail-dialog-msg').textContent = '';
  const acc = google.accounts.find((a) => a.email === m.account && a.provider === m.provider);
  $('mail-dialog-trash').disabled = $('mail-dialog-archive').disabled = acc?.can_modify === false;
  $('mail-dialog-trash').title = $('mail-dialog-archive').title = acc?.can_modify === false ? 'Erst das Konto neu verbinden' : '';
  fill($('mail-dialog-body'), el('p', { class: 'muted' }, 'Lade …'));
  if (!dlg.open) dlg.showModal();
  try {
    const { messages } = await call(m.provider, 'mail-get', { account: m.account, id: m.id });
    if (openThread !== m) return;
    fill($('mail-dialog-body'), messages.map((msg, i) => el('article', { class: 'msg-item' + (msg.mine ? ' mine' : '') },
      el('div', { class: 'row' },
        el('b', {}, msg.mine ? 'Du' : msg.from.replace(/\s*<[^>]+>/, '')),
        el('time', {}, new Date(msg.date).toLocaleString('de-CH', { dateStyle: 'medium', timeStyle: 'short' }))),
      i === messages.length - 1 || messages.length < 3
        ? el('div', { class: 'msg-text' }, msg.body || '(kein Text)')
        : el('details', {}, el('summary', {}, (msg.body || '').slice(0, 90) + ' …'), el('div', { class: 'msg-text' }, msg.body)),
    )));
    if (m.unread) { m.unread = false; renderMails(); }
  } catch (e) {
    fill($('mail-dialog-body'), el('p', { class: 'error' }, 'Die Mail konnte nicht geladen werden: ' + e.message));
  }
}

async function mailAction(action) {
  const m = openThread;
  if (!m) return;
  const btns = [$('mail-dialog-trash'), $('mail-dialog-archive')];
  btns.forEach((b) => { b.disabled = true; });
  try {
    await call(m.provider, action, { account: m.account, id: m.id });
    mails = mails.filter((x) => x !== m);
    $('mail-dialog').close();
    renderMails();
  } catch (e) {
    $('mail-dialog-msg').textContent = e.message;
  } finally {
    btns.forEach((b) => { b.disabled = false; });
  }
}

async function disconnectAccount(a) {
  if (!confirm(`${a.email} vom Dashboard trennen?`)) return;
  try { await call(a.provider, 'disconnect', { email: a.email }); } catch { /* Status wird neu geladen */ }
  await loadGoogle();
}

function renderAccountSelect() {
  const sel = $('event-account');
  const prev = sel.value;
  fill(sel,
    ...google.accounts.map((a) => el('option', { value: accKey(a.provider, a.email) }, `${PROVIDER_NAME[a.provider]}: ${a.email}`)),
    el('option', { value: '' }, 'Nur hier im Dashboard'),
  );
  if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
  sel.hidden = !connected();
}

// ---------- Termine ----------

function renderEvents() {
  const groups = new Map();
  for (const e of allEvents()) {
    const key = isoDay(e.start);
    if (!groups.has(key)) groups.set(key, { label: dayLabel(e.start), items: [] });
    groups.get(key).items.push(e);
  }
  const out = [];
  for (const { label, items } of groups.values()) {
    out.push(el('h3', { class: 'day' }, label));
    out.push(el('ul', { class: 'list' }, items.map(eventItem)));
  }
  fill($('event-list'), out.length ? out : el('p', { class: 'muted' }, `Keine Termine in den nächsten ${RANGE_DAYS} Tagen.`));
  fill($('event-legend'), connected() && [
    ...google.accounts.map((a) => el('span', { class: accClass(a.email, a.provider) }, el('span', { class: 'dot' }), a.email)),
    events.length ? el('span', { class: 'acc-local' }, el('span', { class: 'dot' }), 'Dashboard') : null,
  ]);
  $('event-target').hidden = connected();
  renderOverview();
}

function eventItem(e, withDay = false) {
  let when = 'ganztägig';
  if (!e.all_day) {
    when = fmtTime(e.start);
    if (e.ends_at) when += '–' + fmtTime(new Date(e.ends_at));
  }
  const day = withDay && shortDay(e.start);
  const del = e.source === 'local' && el('button', {
    class: 'icon', type: 'button', title: 'Termin löschen', 'aria-label': 'Termin löschen',
    onclick: async () => {
      const { error } = await sb.from('events').delete().eq('id', e.id);
      if (error) $('event-error').textContent = 'Löschen fehlgeschlagen: ' + error.message;
      else { events = events.filter((x) => x.id !== e.id); renderEvents(); }
    },
  }, '×');
  const title = e.link ? el('a', { href: e.link, target: '_blank', rel: 'noopener' }, e.title) : e.title;
  const sub = [e.location, e.calendar && e.calendar !== e.account ? e.calendar : null].filter(Boolean).join(' · ');
  const extra = (e.accounts || []).slice(1);
  return el('li', { class: 'event ' + (e.source === 'local' ? 'acc-local' : accClass(e.account, e.provider)) },
    el('span', { class: 'bar' }),
    el('span', { class: 'when' }, day && el('small', { class: 'when-day' }, day), when),
    el('div', { class: 'what' }, el('b', {}, title,
      extra.map((a) => el('span', { class: 'dot mini ' + accClass(a.email, a.provider), title: 'auch in ' + a.email }))), sub && el('small', {}, sub)),
    del,
  );
}

async function addEvent(ev) {
  ev.preventDefault();
  const f = ev.currentTarget;
  const btn = f.querySelector('button[type=submit]');
  const allDay = f.allday.checked;
  const date = f.date.value;
  const time = f.time.value;
  if (!allDay && !time) { $('event-error').textContent = 'Bitte eine Uhrzeit angeben oder „ganztägig“ wählen.'; return; }
  const start = allDay ? new Date(date + 'T00:00') : new Date(`${date}T${time}`);
  let end = null;
  if (!allDay && f.end.value) end = new Date(`${date}T${f.end.value}`);
  if (end && end < start) { $('event-error').textContent = 'Das Ende liegt vor dem Beginn.'; return; }

  const item = {
    title: f.title.value.trim(),
    location: f.location.value.trim() || null,
    all_day: allDay,
    starts_at: start.toISOString(),
    ends_at: end && end.toISOString(),
  };
  btn.disabled = true;
  $('event-error').textContent = '';
  try {
    const target = connected() ? f.account.value : '';
    if (target) {
      const [provider, account] = [target.slice(0, target.indexOf('|')), target.slice(target.indexOf('|') + 1)];
      const { event } = await call(provider, 'create-event', {
        ...item, account, date, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      });
      gEvents.push({ ...event, provider });
    } else {
      const { data, error } = await sb.from('events').insert(item).select().single();
      if (error) throw error;
      events.push(data);
    }
    f.title.value = ''; f.location.value = ''; f.time.value = ''; f.end.value = '';
    renderEvents();
  } catch (e) {
    $('event-error').textContent = 'Speichern fehlgeschlagen: ' + e.message;
  } finally {
    btn.disabled = false;
  }
}

// ---------- Todos (Dashboard + Google Tasks) ----------

const tasksAccounts = () => google.accounts.filter((a) => a.provider === 'google' && a.tasks);
const LOCAL = 'local';
const shortMail = (email) => email.split('@')[0];

async function loadTasks() {
  if (!tasksAccounts().length) {
    gTasks = { lists: [], tasks: [], errors: [], loadedAt: Date.now(), loading: false };
    renderTodos();
    return;
  }
  gTasks.loading = true;
  try {
    const r = await call('google', 'tasks');
    gTasks = { lists: r.lists || [], tasks: r.tasks || [], errors: r.errors || [], loadedAt: Date.now(), loading: false };
  } catch (e) {
    gTasks.errors = [e.message];
    gTasks.loading = false;
    gTasks.loadedAt = Date.now();
  }
  renderTodos();
}

// Anzeigenamen der Google-Listen; gleiche Namen in mehreren Konten bekommen das Konto dazu
function googleListLabels() {
  const count = new Map();
  for (const l of gTasks.lists) count.set(l.title.toLowerCase(), (count.get(l.title.toLowerCase()) || 0) + 1);
  const local = new Set(todos.map((t) => t.list.toLowerCase()));
  return new Map(gTasks.lists.map((l) => {
    const dup = count.get(l.title.toLowerCase()) > 1 || local.has(l.title.toLowerCase());
    return [`g:${l.account}:${l.id}`, dup ? `${l.title} · ${shortMail(l.account)}` : l.title];
  }));
}

// Alle Todos in einer Form: { key, source, title, done, due_date, listKey, listLabel, account? }
function allTodos() {
  const labels = googleListLabels();
  const local = todos.map((t) => ({
    ...t, key: 'l:' + t.id, source: LOCAL, listKey: 'l:' + t.list, listLabel: t.list, raw: t,
  }));
  const remote = gTasks.tasks.map((t) => ({
    key: 'g:' + t.id, source: 'google', id: t.id, title: t.title, done: t.done, due_date: t.due,
    account: t.account, list: t.list, listKey: `g:${t.account}:${t.list}`,
    listLabel: labels.get(`g:${t.account}:${t.list}`) || 'Aufgaben', position: t.position, completed: t.completed, raw: t,
  }));
  return [...local, ...remote];
}

const byDue = (a, b) => (a.due_date || '9999').localeCompare(b.due_date || '9999')
  || (a.position || '').localeCompare(b.position || '');

function listEntries(items) {
  const labels = googleListLabels();
  const map = new Map();
  for (const l of gTasks.lists) map.set(`g:${l.account}:${l.id}`, { key: `g:${l.account}:${l.id}`, label: labels.get(`g:${l.account}:${l.id}`), account: l.account });
  for (const t of items) if (!map.has(t.listKey)) map.set(t.listKey, { key: t.listKey, label: t.listLabel, account: t.account });
  return [...map.values()].sort((a, b) => a.label.localeCompare(b.label, 'de'));
}

function renderTodos() {
  const items = allTodos();
  const lists = listEntries(items);
  if (todoList !== 'Alle' && !lists.some((l) => l.key === todoList)) todoList = 'Alle';
  fill($('todo-lists'), [{ key: 'Alle', label: 'Alle' }, ...lists].map((l) => {
    const open = items.filter((t) => !t.done && (l.key === 'Alle' || t.listKey === l.key)).length;
    const b = el('button', { class: 'chip', type: 'button', 'aria-pressed': String(todoList === l.key) },
      l.account && el('span', { class: 'dot mini-left ' + accClass(l.account, 'google') }),
      l.label, open ? el('span', { class: 'count' }, open) : null);
    b.addEventListener('click', () => { todoList = l.key; syncFormToList(); renderTodos(); });
    return b;
  }));
  renderTargetSelect();

  const shown = items.filter((t) => todoList === 'Alle' || t.listKey === todoList);
  const open = shown.filter((t) => !t.done).sort(byDue);
  const done = shown.filter((t) => t.done)
    .sort((a, b) => (b.completed || b.done_at || '').localeCompare(a.completed || a.done_at || ''));
  fill($('todo-items'),
    open.length ? el('ul', { class: 'list' }, open.map((t) => todoItem(t))) : el('p', { class: 'muted' }, gTasks.loading ? 'Lade …' : 'Nichts offen.'),
    done.length ? el('details', {}, el('summary', {}, `Erledigt (${done.length})`),
      el('ul', { class: 'list' }, done.map((t) => todoItem(t)))) : null,
  );
  renderTodoFoot(items);
  renderOverview();
}

// Hinweise unter der Liste: Konten ohne Tasks-Freigabe, Dashboard-Todos übernehmen, Fehler
function renderTodoFoot(items) {
  const missing = google.accounts.filter((a) => a.provider === 'google').filter((a) => !a.tasks);
  const localOpen = items.filter((t) => t.source === LOCAL && !t.done);
  const target = tasksAccounts()[0];
  fill($('todo-foot'),
    gTasks.errors.length ? el('p', { class: 'error' }, gTasks.errors.join(' ')) : null,
    localOpen.length && target ? el('div', { class: 'notice' },
      el('span', {}, `${plural(localOpen.length, 'Todo ist', 'Todos sind')} nur im Dashboard gespeichert.`),
      moveButton(localOpen)) : null,
    missing.length ? el('div', { class: 'notice' },
      el('span', {}, tasksAccounts().length
        ? 'Diese Konten zeigen noch keine Google Tasks. Neu verbinden, um sie auch hier zu sehen:'
        : 'Verbinde deine Google-Konten neu, damit deine Google Tasks hier erscheinen und Änderungen in beide Richtungen gehen:'),
      el('div', { class: 'row' }, missing.map((a) => reconnectTasksButton(a)))) : null,
  );
}

function reconnectTasksButton(a) {
  const btn = el('button', { class: 'btn ghost small', type: 'button' }, el('span', { class: 'dot ' + accClass(a.email, 'google') }), ' ' + a.email);
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      sessionStorage.setItem('return-tab', 'todos');
      const { url } = await call('google', 'auth-url', { hint: a.email });
      location.href = url;
    } catch (e) {
      btn.disabled = false;
      $('todo-error').textContent = e.message;
    }
  });
  return btn;
}

function moveButton(localOpen) {
  const sel = el('select', { 'aria-label': 'Zielkonto' }, tasksAccounts().map((a) => el('option', { value: a.email }, a.email)));
  sel.value = currentTarget() !== LOCAL ? currentTarget() : tasksAccounts()[0].email;
  const btn = el('button', { class: 'btn small', type: 'button' }, 'In Google Tasks übernehmen');
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.textContent = 'Übernehme …';
    try {
      for (const t of localOpen) {
        const { task } = await call('google', 'task-create', {
          account: sel.value, title: t.title, due: t.due_date,
          list_title: t.list === 'Allgemein' ? '' : t.list,
        });
        gTasks.tasks.push(task);
        const { error } = await sb.from('todos').delete().eq('id', t.id);
        if (error) throw new Error(error.message);
        todos = todos.filter((x) => x.id !== t.id);
      }
      $('todo-error').textContent = '';
    } catch (e) {
      $('todo-error').textContent = 'Übernehmen fehlgeschlagen: ' + e.message;
    }
    await loadTasks();
  });
  return el('div', { class: 'row' }, sel, btn);
}

// ----- Formular: wohin wird gespeichert? -----

function currentTarget() {
  const saved = localStorage.getItem('todo-target');
  const accs = tasksAccounts();
  if (saved === LOCAL || accs.some((a) => a.email === saved)) return saved;
  return accs[0]?.email || LOCAL;
}

function renderTargetSelect() {
  const sel = $('todo-target');
  const accs = tasksAccounts();
  sel.hidden = !accs.length;
  fill(sel, accs.map((a) => el('option', { value: a.email }, 'Google Tasks · ' + a.email)),
    el('option', { value: LOCAL }, 'Nur im Dashboard'));
  sel.value = currentTarget();
  if (!sel.dataset.wired) {
    sel.dataset.wired = '1';
    sel.addEventListener('change', () => { localStorage.setItem('todo-target', sel.value); renderListNames(); });
  }
  renderListNames();
}

function renderListNames() {
  const target = $('todo-target').value || LOCAL;
  const names = target === LOCAL
    ? [...new Set(todos.map((t) => t.list))]
    : gTasks.lists.filter((l) => l.account === target).map((l) => l.title);
  fill($('list-names'), names.sort((a, b) => a.localeCompare(b, 'de')).map((n) => el('option', { value: n })));
  $('todo-list-input').placeholder = target === LOCAL ? 'Liste (z. B. Einkauf)' : 'Liste (leer = Standardliste)';
}

// Beim Klick auf eine Liste das Formular passend vorbelegen
function syncFormToList() {
  if (todoList === 'Alle') return;
  if (todoList.startsWith('l:')) {
    localStorage.setItem('todo-target', LOCAL);
    $('todo-list-input').value = todoList.slice(2);
    return;
  }
  const l = gTasks.lists.find((x) => `g:${x.account}:${x.id}` === todoList);
  if (!l) return;
  localStorage.setItem('todo-target', l.account);
  $('todo-list-input').value = l.title;
}

function todoItem(t, compact = false) {
  const today = isoDay(new Date());
  const overdue = !t.done && t.due_date && t.due_date < today;
  const due = t.due_date && el('small', { class: overdue ? 'overdue' : '' },
    t.due_date === today ? 'heute' : new Date(t.due_date + 'T00:00').toLocaleDateString('de-CH', { day: 'numeric', month: 'short' }));
  const box = el('input', { type: 'checkbox', checked: t.done, 'aria-label': 'Erledigt' });
  box.addEventListener('change', () => setDone(t, box.checked, box));
  return el('li', { class: 'todo' + (t.done ? ' done' : '') },
    el('label', {}, box, el('span', {}, t.title)),
    (compact || todoList === 'Alle') && el('small', { class: 'tag' },
      t.account && el('span', { class: 'dot mini-left ' + accClass(t.account, 'google') }), t.listLabel),
    due,
    !compact && el('button', {
      class: 'icon', type: 'button', title: 'Löschen', 'aria-label': 'Todo löschen',
      onclick: () => deleteTodo(t),
    }, '×'),
  );
}

async function addTodo(ev) {
  ev.preventDefault();
  const f = ev.currentTarget;
  const btn = f.querySelector('button[type=submit]');
  const title = f.title.value.trim();
  const listName = f.list.value.trim();
  const target = tasksAccounts().length ? f.target.value : LOCAL;
  if (!title) return;
  btn.disabled = true;
  try {
    if (target === LOCAL) {
      const { data, error } = await sb.from('todos')
        .insert({ title, list: listName || 'Allgemein', due_date: f.due.value || null }).select().single();
      if (error) throw new Error(error.message);
      todos.push(data);
    } else {
      const known = gTasks.lists.find((l) => l.account === target && l.title.toLowerCase() === listName.toLowerCase());
      const { task } = await call('google', 'task-create', {
        account: target, title, due: f.due.value || null,
        ...(known ? { list: known.id } : { list_title: listName }),
      });
      gTasks.tasks.push(task);
      if (!known && listName) { await loadTasks(); }
    }
    $('todo-error').textContent = '';
    f.title.value = ''; f.due.value = '';
    f.title.focus();
  } catch (e) {
    $('todo-error').textContent = 'Speichern fehlgeschlagen: ' + e.message;
  }
  btn.disabled = false;
  renderTodos();
}

async function setDone(t, done, box) {
  box.disabled = true;
  try {
    if (t.source === LOCAL) {
      const patch = { done, done_at: done ? new Date().toISOString() : null };
      const { error } = await sb.from('todos').update(patch).eq('id', t.id);
      if (error) throw new Error(error.message);
      Object.assign(t.raw, patch);
    } else {
      const { task } = await call('google', 'task-update', { account: t.account, list: t.list, id: t.id, done });
      Object.assign(t.raw, task);
    }
    $('todo-error').textContent = '';
  } catch (e) {
    $('todo-error').textContent = 'Ändern fehlgeschlagen: ' + e.message;
  }
  renderTodos();
}

async function deleteTodo(t) {
  try {
    if (t.source === LOCAL) {
      const { error } = await sb.from('todos').delete().eq('id', t.id);
      if (error) throw new Error(error.message);
      todos = todos.filter((x) => x.id !== t.id);
    } else {
      await call('google', 'task-delete', { account: t.account, list: t.list, id: t.id });
      gTasks.tasks = gTasks.tasks.filter((x) => x.id !== t.id);
    }
    $('todo-error').textContent = '';
  } catch (e) {
    $('todo-error').textContent = 'Löschen fehlgeschlagen: ' + e.message;
  }
  renderTodos();
}
