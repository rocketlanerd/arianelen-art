// Persönliche Übersicht: Mails (Gmail), Termine (Google Kalender + eigene) und Todos.
import { $, el, isoDay } from './util.js';

let sb = null;
let todos = [];
let events = [];
let gEvents = [];
let mails = [];
let google = { accounts: [], configured: true, error: null };
const connected = () => google.accounts.length > 0;
let todoList = 'Alle';

const DAY_MS = 86400000;
// replaceChildren würde null als Text "null" einfügen
const fill = (node, ...kids) => node.replaceChildren(...kids.flat().filter((k) => k != null && k !== false));
const RANGE_DAYS = 30;

const fmtTime = (d) => d.toLocaleTimeString('de-CH', { hour: '2-digit', minute: '2-digit' });
function dayLabel(d) {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const day = new Date(d); day.setHours(0, 0, 0, 0);
  const diff = Math.round((day - today) / DAY_MS);
  if (diff === 0) return 'Heute';
  if (diff === 1) return 'Morgen';
  return day.toLocaleDateString('de-CH', { weekday: 'long', day: 'numeric', month: 'long' });
}
function relDate(s) {
  const d = new Date(s);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  if (d >= today) return fmtTime(d);
  return d.toLocaleDateString('de-CH', { day: 'numeric', month: 'short' });
}

async function google_(action, payload = {}) {
  const { data, error } = await sb.functions.invoke('google', { body: { action, ...payload } });
  if (error) {
    let msg = error.message;
    try { const j = await error.context.json(); msg = j.error || msg; } catch { /* keine JSON-Antwort */ }
    throw new Error(msg);
  }
  return data;
}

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
}

export async function loadPlanner() {
  const params = new URLSearchParams(location.search);
  if (params.has('google')) {
    const status = params.get('google');
    history.replaceState(null, '', location.pathname);
    if (status !== 'ok') google.error = 'Die Verbindung mit Google hat nicht geklappt (' + status + ').';
  }
  await Promise.all([loadTodos(), loadEvents(), loadGoogle()]);
}

export function clearPlanner() {
  todos = []; events = []; gEvents = []; mails = [];
  google = { accounts: [], configured: true, error: null };
}

async function loadTodos() {
  const { data, error } = await sb.from('todos').select('*')
    .order('done').order('due_date', { nullsFirst: false }).order('created_at');
  todos = error ? [] : data;
  $('todo-error').textContent = error ? 'Todos konnten nicht geladen werden: ' + error.message : '';
  renderTodos();
}

async function loadEvents() {
  const from = new Date(); from.setHours(0, 0, 0, 0);
  const to = new Date(from.getTime() + RANGE_DAYS * DAY_MS);
  const { data, error } = await sb.from('events').select('*')
    .gte('starts_at', from.toISOString()).lt('starts_at', to.toISOString()).order('starts_at');
  events = error ? [] : data;
  $('event-error').textContent = error ? 'Termine konnten nicht geladen werden: ' + error.message : '';
  renderEvents();
}

async function loadGoogle() {
  if (!sb) return;
  fill($('mail-list'), el('p', { class: 'muted' }, 'Lade …'));
  try {
    const status = await google_('status');
    google = { ...google, ...status };
    if (connected()) {
      const from = new Date(); from.setHours(0, 0, 0, 0);
      const to = new Date(from.getTime() + RANGE_DAYS * DAY_MS);
      const [m, c] = await Promise.all([
        google_('mails'),
        google_('events', { from: from.toISOString(), to: to.toISOString() }),
      ]);
      mails = m.mails || [];
      gEvents = c.events || [];
      const errs = [...(m.errors || []), ...(c.errors || [])];
      google.error = errs.length ? errs.join(' ') : null;
    }
  } catch (e) {
    google.error = e.message;
  }
  renderMails();
  renderEvents();
}

// ---------- Mails ----------

function renderMails() {
  const box = $('mail-list');
  $('mail-count').textContent = connected() ? String(mails.length) : '';
  $('mail-refresh').hidden = !connected();
  renderAccountSelect();
  if (!google.configured) {
    fill(box, el('p', { class: 'muted' },
      'Gmail ist noch nicht eingerichtet. Sobald die Google-Zugangsdaten hinterlegt sind, erscheint hier ein Knopf zum Verbinden.'));
    return;
  }
  const btn = el('button', { class: connected() ? 'linkish' : 'btn', type: 'button' },
    connected() ? '+ weiteres Konto verbinden' : 'Mit Google verbinden');
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      const { url } = await google_('auth-url');
      location.href = url;
    } catch (e) {
      btn.disabled = false;
      google.error = e.message;
      renderMails();
    }
  });
  if (!connected()) {
    fill(box,
      el('p', { class: 'muted' }, 'Verbinde dein Google-Konto, um unbeantwortete Mails und deine Kalendertermine hier zu sehen.'),
      btn,
      google.error && el('p', { class: 'error' }, google.error),
    );
    return;
  }
  const items = mails.map((m) => el('li', { class: 'mail' + (m.unread ? ' unread' : '') },
    el('a', { href: m.link, target: '_blank', rel: 'noopener' },
      el('div', { class: 'row' }, el('b', {}, m.from), el('time', { datetime: m.date }, relDate(m.date))),
      google.accounts.length > 1 && el('small', { class: 'tag' }, m.account),
      el('div', { class: 'subject' }, m.subject || '(ohne Betreff)'),
      el('div', { class: 'snippet' }, m.snippet),
    ),
  ));
  fill(box,
    items.length ? el('ul', { class: 'list' }, items) : el('p', { class: 'muted' }, 'Alles beantwortet. 🎉'),
    google.error && el('p', { class: 'error' }, google.error),
    el('details', { class: 'foot' },
      el('summary', {}, `Verbundene Konten (${google.accounts.length})`),
      el('ul', { class: 'accounts' }, google.accounts.map((a) => el('li', {},
        a.email, ' ',
        el('button', { class: 'linkish', type: 'button', onclick: () => disconnectGoogle(a.email) }, 'trennen')))),
      btn),
  );
}

async function disconnectGoogle(email) {
  try { await google_('disconnect', { email }); } catch { /* Status wird neu geladen */ }
  await loadGoogle();
}

function renderAccountSelect() {
  const sel = $('event-account');
  const prev = sel.value;
  fill(sel,
    ...google.accounts.map((a) => el('option', { value: a.email }, 'Google: ' + a.email)),
    el('option', { value: '' }, 'Nur hier im Dashboard'),
  );
  if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
  sel.hidden = !connected();
}

// ---------- Termine ----------

function renderEvents() {
  const all = [
    ...gEvents.map((e) => ({ ...e, source: 'google' })),
    ...events.map((e) => ({ ...e, source: 'local' })),
  ].sort((a, b) => new Date(a.starts_at) - new Date(b.starts_at));

  const groups = new Map();
  for (const e of all) {
    const start = e.all_day ? new Date(e.starts_at.slice(0, 10) + 'T00:00') : new Date(e.starts_at);
    const key = isoDay(start);
    if (!groups.has(key)) groups.set(key, { label: dayLabel(start), items: [] });
    groups.get(key).items.push({ ...e, start });
  }

  const out = [];
  for (const { label, items } of groups.values()) {
    out.push(el('h3', { class: 'day' }, label));
    out.push(el('ul', { class: 'list' }, items.map(eventItem)));
  }
  fill($('event-list'), ...(out.length ? out
    : [el('p', { class: 'muted' }, `Keine Termine in den nächsten ${RANGE_DAYS} Tagen.`)]));
  $('event-target').hidden = connected();
}

function eventItem(e) {
  let when = 'ganztägig';
  if (!e.all_day) {
    when = fmtTime(e.start);
    if (e.ends_at) when += '–' + fmtTime(new Date(e.ends_at));
  }
  const del = e.source === 'local' && el('button', {
    class: 'icon', type: 'button', title: 'Termin löschen', 'aria-label': 'Termin löschen',
    onclick: async () => {
      const { error } = await sb.from('events').delete().eq('id', e.id);
      if (error) $('event-error').textContent = 'Löschen fehlgeschlagen: ' + error.message;
      else { events = events.filter((x) => x.id !== e.id); renderEvents(); }
    },
  }, '×');
  const title = e.link ? el('a', { href: e.link, target: '_blank', rel: 'noopener' }, e.title) : e.title;
  return el('li', { class: 'event' },
    el('span', { class: 'when' }, when),
    el('div', { class: 'what' }, el('b', {}, title),
      (e.location || (e.calendar && google.accounts.length > 0)) && el('small', {}, [e.location, e.calendar].filter(Boolean).join(' · '))),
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
  if (allDay) end = new Date(start.getTime() + DAY_MS);
  else if (f.end.value) end = new Date(`${date}T${f.end.value}`);
  if (end && end < start) { $('event-error').textContent = 'Das Ende liegt vor dem Beginn.'; return; }

  const item = {
    title: f.title.value.trim(),
    location: f.location.value.trim() || null,
    all_day: allDay,
    starts_at: allDay ? date : start.toISOString(),
    ends_at: allDay ? null : end && end.toISOString(),
  };
  btn.disabled = true;
  $('event-error').textContent = '';
  try {
    const account = connected() ? f.account.value : '';
    if (account) {
      const { event } = await google_('create-event', {
        ...item,
        account,
        date,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      });
      gEvents.push(event);
    } else {
      if (allDay) item.starts_at = start.toISOString();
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

// ---------- Todos ----------

function listNames() {
  return [...new Set(todos.map((t) => t.list))].sort((a, b) => a.localeCompare(b, 'de'));
}

function renderTodos() {
  const names = listNames();
  if (todoList !== 'Alle' && !names.includes(todoList)) todoList = 'Alle';
  fill($('todo-lists'), ...['Alle', ...names].map((n) => {
    const open = todos.filter((t) => !t.done && (n === 'Alle' || t.list === n)).length;
    const b = el('button', { class: 'chip', type: 'button', 'aria-pressed': String(todoList === n) },
      n, open ? el('span', { class: 'count' }, open) : null);
    b.addEventListener('click', () => { todoList = n; renderTodos(); });
    return b;
  }));
  fill($('list-names'), ...names.map((n) => el('option', { value: n })));
  if (todoList !== 'Alle') $('todo-list-input').value = todoList;

  const shown = todos.filter((t) => todoList === 'Alle' || t.list === todoList);
  const open = shown.filter((t) => !t.done);
  const done = shown.filter((t) => t.done);
  $('todo-count').textContent = String(todos.filter((t) => !t.done).length);
  fill($('todo-items'), 
    open.length ? el('ul', { class: 'list' }, open.map(todoItem)) : el('p', { class: 'muted' }, 'Nichts offen.'),
    done.length ? el('details', {}, el('summary', {}, `Erledigt (${done.length})`),
      el('ul', { class: 'list' }, done.map(todoItem))) : null,
  );
}

function todoItem(t) {
  const today = isoDay(new Date());
  const overdue = !t.done && t.due_date && t.due_date < today;
  const due = t.due_date && el('small', { class: overdue ? 'overdue' : '' },
    t.due_date === today ? 'heute' : new Date(t.due_date + 'T00:00').toLocaleDateString('de-CH', { day: 'numeric', month: 'short' }));
  const box = el('input', { type: 'checkbox', checked: t.done, 'aria-label': 'Erledigt' });
  box.addEventListener('change', () => updateTodo(t, { done: box.checked, done_at: box.checked ? new Date().toISOString() : null }));
  return el('li', { class: 'todo' + (t.done ? ' done' : '') },
    el('label', {}, box, el('span', {}, t.title)),
    todoList === 'Alle' && el('small', { class: 'tag' }, t.list),
    due,
    el('button', {
      class: 'icon', type: 'button', title: 'Löschen', 'aria-label': 'Todo löschen',
      onclick: () => deleteTodo(t),
    }, '×'),
  );
}

async function addTodo(ev) {
  ev.preventDefault();
  const f = ev.currentTarget;
  const btn = f.querySelector('button[type=submit]');
  const item = {
    title: f.title.value.trim(),
    list: f.list.value.trim() || 'Allgemein',
    due_date: f.due.value || null,
  };
  if (!item.title) return;
  btn.disabled = true;
  const { data, error } = await sb.from('todos').insert(item).select().single();
  btn.disabled = false;
  if (error) { $('todo-error').textContent = 'Speichern fehlgeschlagen: ' + error.message; return; }
  $('todo-error').textContent = '';
  todos.push(data);
  f.title.value = ''; f.due.value = '';
  f.title.focus();
  renderTodos();
}

async function updateTodo(t, patch) {
  const { error } = await sb.from('todos').update(patch).eq('id', t.id);
  if (error) { $('todo-error').textContent = 'Ändern fehlgeschlagen: ' + error.message; return; }
  Object.assign(t, patch);
  renderTodos();
}

async function deleteTodo(t) {
  const { error } = await sb.from('todos').delete().eq('id', t.id);
  if (error) { $('todo-error').textContent = 'Löschen fehlgeschlagen: ' + error.message; return; }
  todos = todos.filter((x) => x.id !== t.id);
  renderTodos();
}
