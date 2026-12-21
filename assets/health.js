// Gesundheit: Daten von Fitbit / Pixel Watch über die Google Health API (Edge Function "google", Aktion "health").
import { $, el, isoDay } from './util.js?v=20261221c';

let sb = null;
let data = null; // Antwort der Funktion
let error = null;
let loading = false;
let timer = null;

const STEP_GOAL = 10000;
const REFRESH_MS = 15 * 60_000;

const fill = (node, ...kids) => node.replaceChildren(...kids.flat().filter((k) => k != null && k !== false));
const fmtInt = (n) => n == null ? '–' : Math.round(n).toLocaleString('de-CH');
const fmtDur = (min) => {
  if (min == null) return '–';
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  return h ? `${h} h ${String(m).padStart(2, '0')} min` : `${m} min`;
};
const fmtTime = (s) => s ? new Date(s).toLocaleTimeString('de-CH', { hour: '2-digit', minute: '2-digit' }) : '';
const weekday = (iso) => new Date(iso + 'T00:00').toLocaleDateString('de-CH', { weekday: 'short' }).replace('.', '');

async function call(action, payload = {}) {
  const { data: d, error: e } = await sb.functions.invoke('google', { body: { action, ...payload } });
  if (e) {
    let msg = e.message;
    try { const j = await e.context.json(); msg = j.error || msg; } catch { /* keine JSON-Antwort */ }
    throw new Error(msg);
  }
  return d;
}

export function initHealth(client) {
  sb = client;
  $('health-refresh').addEventListener('click', () => loadHealth());
}

export async function loadHealth() {
  if (!sb) return;
  clearInterval(timer);
  timer = setInterval(loadHealth, REFRESH_MS);
  loading = true;
  render();
  try {
    data = await call('health', { today: isoDay(new Date()) });
    // Datum der Nacht = Aufwachtag in lokaler Zeit (unabhängig vom Format der API)
    for (const n of data.sleep ?? []) if (n.end) n.date = isoDay(new Date(n.end));
    error = data.errors?.length ? data.errors.join(' ') : null;
  } catch (e) {
    error = e.message;
  }
  loading = false;
  render();
}

export function clearHealth() {
  clearInterval(timer);
  data = null; error = null;
}

// Die Hauptnacht: längster Schlaf, der heute endet (sonst der neueste)
function lastNight() {
  const list = data?.sleep ?? [];
  const today = isoDay(new Date());
  const tonight = list.filter((s) => s.date === today);
  const pool = tonight.length ? tonight : list.slice(0, 1);
  return pool.reduce((best, s) => (!best || s.asleep_min > best.asleep_min ? s : best), null);
}

function nightsByDate() {
  const m = new Map();
  for (const s of data?.sleep ?? []) m.set(s.date, (m.get(s.date) ?? 0) + s.asleep_min);
  return m;
}

function bars(items, { max, goal, cls, label }) {
  const top = Math.max(max ?? 0, goal ?? 0, ...items.map((i) => i.value ?? 0), 1);
  const today = isoDay(new Date());
  return el('div', { class: 'bars ' + cls, role: 'img', 'aria-label': label },
    items.map((i) => {
      const bar = el('span', { class: 'bar' + (goal && i.value >= goal ? ' hit' : '') });
      bar.style.height = `${Math.round(((i.value ?? 0) / top) * 100)}%`;
      return el('div', { class: 'col' + (i.date === today ? ' is-today' : ''), title: `${weekday(i.date)}: ${i.text}` },
        el('span', { class: 'val' }, i.short ?? ''),
        el('div', { class: 'track' }, bar),
        el('small', {}, i.date === today ? 'heute' : weekday(i.date)));
    }));
}

function setTile() {
  const n = $('tile-health-n');
  const sub = $('tile-health-sub');
  if (!data?.connected) {
    n.textContent = '–';
    sub.textContent = loading ? 'Lädt …' : 'Noch nicht verbunden';
    return;
  }
  const today = data.days?.at(-1);
  n.textContent = fmtInt(today?.steps);
  const night = lastNight();
  sub.textContent = night ? `Schritte · Schlaf ${fmtDur(night.asleep_min)}` : 'Schritte heute';
}

function connectPanel() {
  const btn = el('button', { class: 'btn', type: 'button' }, 'Fitbit-Daten freigeben');
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      const { url } = await call('auth-url', { health: true });
      sessionStorage.setItem('return-tab', 'health');
      location.href = url;
    } catch (e) {
      btn.disabled = false;
      error = e.message;
      render();
    }
  });
  return el('article', { class: 'panel accent-health' },
    el('p', {}, 'Verbinde das Google-Konto, mit dem deine Fitbit bzw. Pixel Watch verknüpft ist. Das Dashboard liest dann Schritte, Schlaf, Ruhepuls und Gewicht, nur lesend.'),
    el('small', { class: 'muted' }, 'Google fragt dich nach den Gesundheits-Berechtigungen. Mails und Kalender dieses Kontos bleiben wie bisher.'),
    el('div', {}, btn));
}

function render() {
  setTile();
  $('health-refresh').hidden = !data?.connected;
  $('health-refresh').disabled = loading;
  $('health-refresh').textContent = loading ? 'Lädt …' : 'Neu laden';
  const box = $('health-box');
  const err = error && el('p', { class: 'error' }, error);

  if (!data) { fill(box, el('p', { class: 'muted' }, loading ? 'Lade …' : ''), err); return; }
  if (!data.connected) { fill(box, connectPanel(), err); return; }

  const days = data.days ?? [];
  const today = days.at(-1) ?? {};
  const week = days.filter((d) => d.steps != null);
  const avg = week.length ? week.reduce((a, d) => a + d.steps, 0) / week.length : null;
  const pct = Math.min(100, Math.round(((today.steps ?? 0) / STEP_GOAL) * 100));
  const progress = el('span', { class: 'fill' });
  progress.style.width = pct + '%';

  const steps = el('article', { class: 'panel accent-health h-steps' },
    el('header', {}, el('h2', {}, 'Schritte heute'), el('small', { class: 'muted' }, `Ziel ${fmtInt(STEP_GOAL)}`)),
    el('div', { class: 'big' }, fmtInt(today.steps)),
    el('div', { class: 'progress', role: 'progressbar', 'aria-valuenow': pct, 'aria-valuemin': 0, 'aria-valuemax': 100 }, progress),
    el('div', { class: 'facts' },
      el('span', {}, el('b', {}, today.distance_m != null ? (today.distance_m / 1000).toLocaleString('de-CH', { maximumFractionDigits: 1 }) + ' km' : '–'), ' Distanz'),
      el('span', {}, el('b', {}, today.azm != null ? today.azm + ' min' : '–'), ' Aktivzonen')),
    bars(days.map((d) => ({ date: d.date, value: d.steps, text: fmtInt(d.steps) + ' Schritte',
      short: d.steps != null ? (d.steps >= 1000 ? Math.round(d.steps / 100) / 10 + 'k' : String(d.steps)) : '' })),
    { goal: STEP_GOAL, cls: 'steps', label: 'Schritte der letzten 7 Tage' }),
    el('small', { class: 'muted' }, avg != null ? `Schnitt 7 Tage: ${fmtInt(avg)} Schritte` : ''),
  );

  const night = lastNight();
  const byDate = nightsByDate();
  let sleep;
  if (night) {
    const parts = [['deep', 'Tief', night.deep_min], ['light', 'Leicht', night.light_min], ['rem', 'REM', night.rem_min], ['awake', 'Wach', night.awake_min]]
      .filter(([, , v]) => v);
    const total = parts.reduce((a, [, , v]) => a + v, 0) || 1;
    const stack = el('div', { class: 'stages' }, parts.map(([k, label, v]) => {
      const s = el('span', { class: 'st-' + k, title: `${label}: ${fmtDur(v)}` });
      s.style.flexGrow = String(v / total);
      return s;
    }));
    sleep = el('article', { class: 'panel accent-sleep h-sleep' },
      el('header', {}, el('h2', {}, 'Schlaf letzte Nacht'), el('small', { class: 'muted' }, `${fmtTime(night.start)}–${fmtTime(night.end)}`)),
      el('div', { class: 'big' }, fmtDur(night.asleep_min)),
      parts.length > 1 && stack,
      parts.length > 1 && el('div', { class: 'legend' }, parts.map(([k, label, v]) =>
        el('span', { class: 'st-' + k }, el('span', { class: 'dot' }), `${label} ${fmtDur(v)}`))),
      bars(days.map((d) => ({ date: d.date, value: byDate.get(d.date) ?? null, text: fmtDur(byDate.get(d.date)),
        short: byDate.has(d.date) ? (byDate.get(d.date) / 60).toLocaleString('de-CH', { maximumFractionDigits: 1 }) + 'h' : '' })),
      { goal: 7 * 60, cls: 'sleep', label: 'Schlaf der letzten 7 Nächte' }),
    );
  } else {
    sleep = el('article', { class: 'panel accent-sleep' }, el('header', {}, el('h2', {}, 'Schlaf')),
      el('p', { class: 'muted' }, 'Keine Schlafdaten der letzten 7 Tage.'));
  }

  const rhr = data.resting_hr ?? [];
  const lastRhr = rhr.at(-1);
  const heart = el('article', { class: 'panel accent-heart' },
    el('header', {}, el('h2', {}, 'Ruhepuls')),
    lastRhr ? el('div', { class: 'big' }, String(lastRhr.bpm), el('small', {}, ' bpm')) : el('p', { class: 'muted' }, 'Keine Daten.'),
    rhr.length > 1 && el('small', { class: 'muted' }, `7 Tage: ${Math.min(...rhr.map((r) => r.bpm))}–${Math.max(...rhr.map((r) => r.bpm))} bpm`),
  );
  const weight = data.weight && el('article', { class: 'panel accent-heart' },
    el('header', {}, el('h2', {}, 'Gewicht')),
    el('div', { class: 'big' }, data.weight.kg.toLocaleString('de-CH'), el('small', {}, ' kg')),
    data.weight.date && el('small', { class: 'muted' }, 'gemessen ' + new Date(data.weight.date + 'T00:00').toLocaleDateString('de-CH', { day: 'numeric', month: 'short' })),
  );

  fill(box,
    el('div', { class: 'health-grid' }, steps, sleep, el('div', { class: 'health-side' }, heart, weight)),
    err,
    el('small', { class: 'muted foot' }, `Daten von ${data.account} über Google Health. Die Uhr synchronisiert nicht sofort, neue Werte können ein paar Minuten dauern.`),
  );
}
